import { readPublicProjectImage } from '@saq/db';

export const dynamic = 'force-dynamic';

export async function GET(_request: Request, context: { params: Promise<{ projectId: string; imageId: string }> }) {
  const { projectId, imageId } = await context.params;
  try {
    const image = await readPublicProjectImage(projectId, imageId);
    if (!image) return Response.json({ error: 'not_found' }, { status: 404 });
    return new Response(image.bytes as BodyInit, { headers: {
      'Content-Type': image.mediaType,
      'Content-Length': String(image.bytes.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  } catch {
    return Response.json({ error: 'Изображение недоступно' }, { status: 503 });
  }
}
