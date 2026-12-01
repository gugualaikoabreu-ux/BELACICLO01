import { z } from "zod";
import { getDb } from "@/lib/db";
import { isAdminRequest } from "@/lib/admin";
import { enforceRateLimit, requestIp } from "@/lib/rate-limit";
import { normalizeVariantKey } from "@/lib/product-variant-key";
import { categorySlug } from "@/lib/category-slug";
import { productImageUrlSchema } from "@/lib/product-image-url";

const createSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120),
  name: z.string().trim().min(2).max(140),
  description: z.string().trim().min(5).max(5000),
  department: z.enum(["FEMININA", "INFANTIL"]),
  category: z.string().trim().min(2).max(80),
  priceCents: z.number().int().positive().max(100_000_000),
  promotionalPriceCents: z.number().int().positive().nullable().optional(),
  weightGrams: z.number().int().positive().max(30_000).nullable().optional(),
  lengthCm: z.number().int().positive().max(100).nullable().optional(),
  widthCm: z.number().int().positive().max(100).nullable().optional(),
  heightCm: z.number().int().positive().max(100).nullable().optional(),
  images: z.array(z.object({ url: productImageUrlSchema, alt: z.string().trim().min(3).max(250), position: z.number().int().nonnegative() })).max(12).default([]),
  variants: z.array(z.object({ size: z.string().trim().min(1).max(30), color: z.string().trim().max(60).optional(), stock: z.number().int().nonnegative() })).max(100).default([]).superRefine((variants, context) => {
    const seen = new Set<string>();
    variants.forEach((variant, index) => {
    const key = normalizeVariantKey(variant.size, variant.color);
      if (seen.has(key)) context.addIssue({ code: "custom", path: [index], message: "Tamanho e cor duplicados." });
      seen.add(key);
    });
  }),
  relatedIds: z.array(z.string().min(1)).max(20).default([])
});

export async function GET(request: Request) {
  if (!await isAdminRequest(request)) return Response.json({ message: "Acesso restrito." }, { status: 401 });
  try {
    const products = await getDb().product.findMany({ orderBy: { updatedAt: "desc" }, include: { variants: { include: { movements: { orderBy: { createdAt: "desc" }, take: 5 } } }, images: { orderBy: { position: "asc" } }, related: true } });
    return Response.json({ products });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code).slice(0, 40) : error instanceof Error ? error.name : "unknown";
    console.error("[admin products] Product and stock query failed", { code });
    return Response.json({ message: "Não foi possível consultar os produtos." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!await isAdminRequest(request)) return Response.json({ message: "Acesso restrito." }, { status: 401 });
  let stage = "rate_limit";
  try {
    if (!await enforceRateLimit("admin-products", requestIp(request), 60, 60)) return Response.json({ message: "Limite temporário excedido." }, { status: 429 });
    stage = "validate_payload";
    const parsed = createSchema.safeParse(await request.json());
    if (!parsed.success) return Response.json({ message: "Dados de produto inválidos.", fields: parsed.error.flatten().fieldErrors }, { status: 400 });
    const { priceCents, promotionalPriceCents, images, variants, relatedIds, ...data } = parsed.data;
    if (promotionalPriceCents != null && promotionalPriceCents >= priceCents) return Response.json({ message: "O preço promocional precisa ser menor que o preço oficial." }, { status: 400 });
    const db = getDb();
    stage = "check_slug";
    const existing = await db.product.findUnique({ where: { slug: data.slug }, select: { id: true } });
    if (existing) return Response.json({ message: "Este identificador URL já está sendo usado. Escolha outro identificador para o produto." }, { status: 409 });
    stage = "save_product";
    const product = await db.$transaction(async (tx) => {
      const categoryRef = await tx.category.upsert({
        where: { slug: categorySlug(data.category, data.department) },
        create: { slug: categorySlug(data.category, data.department), name: data.category, department: data.department },
        update: { name: data.category, department: data.department },
      });
      const created = await tx.product.create({ data: {
        ...data,
        categoryId: categoryRef.id,
        active: false,
        demo: false,
        price: priceCents,
        promotionalPrice: promotionalPriceCents ?? null,
        images: { create: images },
        variants: { create: variants.map((variant) => ({ ...variant, color: variant.color?.trim() || null })) },
        related: { create: relatedIds.map((relatedId) => ({ relatedId })) }
      }, include: { variants: true } });
      for (const variant of created.variants) {
        if (variant.stock > 0) await tx.stockMovement.create({ data: { variantId: variant.id, delta: variant.stock, reason: "Estoque inicial no cadastro do produto" } });
      }
      return created;
    });
    return Response.json({ product }, { status: 201 });
  } catch (error) {
    const errorCode = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code).slice(0, 40) : null;
    console.error("[admin-products] create failed", {
      stage,
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorCode,
    });
    if (errorCode === "P2002") return Response.json({ message: "Este identificador URL já está sendo usado. Escolha outro identificador para o produto." }, { status: 409 });
    if (errorCode === "P2003") return Response.json({ message: "Não foi possível relacionar o produto aos dados atuais da loja. Atualize o painel e tente novamente." }, { status: 409 });
    if (errorCode === "P2021" || errorCode === "P2022") return Response.json({ message: "O banco da loja está sem uma tabela ou coluna necessária para cadastrar produtos. A equipe precisa atualizar o schema do banco." }, { status: 503 });
    return Response.json({ message: "Não foi possível gravar o produto no banco agora. Os dados preenchidos foram mantidos; tente novamente em instantes." }, { status: 503 });
  }
}
