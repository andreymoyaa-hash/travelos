import { NextRequest, NextResponse } from "next/server";
import { getTravelSession, readTravelSessionToken } from "@/lib/supabase/session";
import { createTravelClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const BUCKET = "nioli-lite-pin-receipts";
const ID_PATTERN = /^receipt-[a-zA-Z0-9_-]{6,80}$/;
const IMAGE_PATTERN = /^(receipt-[a-zA-Z0-9_-]{6,80})\.(jpg|jpeg|png|webp)$/i;
type Receipt = Record<string, unknown> & { id: string };
type StoredImage = { name: string; id: string };
const utf8 = new TextEncoder();
const readString = (value: unknown): string => typeof value === "string" ? value : "";
const clean = (value: unknown) => value === null || value === undefined ? "" : String(value);

function csvCell(value: unknown): string {
  const valueString = clean(value);
  // Block spreadsheet formula injection while preserving the visible receipt text.
  const safe = /^[\s\x00-\x1f]*[=+@-]/.test(valueString) && !/^-?\d+(\.\d+)?$/.test(valueString)
    ? "'" + valueString : valueString;
  return '"' + safe.replace(/"/g, '""') + '"';
}
function zipName(value: string): string {
  if (!/^[a-zA-Z0-9._/-]{1,200}$/.test(value) || value.includes("..")) throw new Error("INVALID_FILENAME");
  return value;
}
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const u16 = (view: DataView, offset: number, value: number) => view.setUint16(offset, value, true);
const u32 = (view: DataView, offset: number, value: number) => view.setUint32(offset, value >>> 0, true);
const zipDate = new Date();
const zipTime = (zipDate.getHours() << 11) | (zipDate.getMinutes() << 5) | (zipDate.getSeconds() >> 1);
const zipDay = ((zipDate.getFullYear() - 1980) << 9) | ((zipDate.getMonth() + 1) << 5) | zipDate.getDate();

type Entry = { name: string; load: () => Promise<Uint8Array> };
type IndexEntry = { name: Uint8Array; crc: number; size: number; offset: number };
function streamZip(entries: Entry[]): ReadableStream<Uint8Array> {
  const index: IndexEntry[] = [];
  let offset = 0;
  let next = 0;
  let complete = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (next < entries.length) {
          const entry = entries[next++];
          const name = utf8.encode(zipName(entry.name));
          const content = await entry.load();
          if (content.byteLength > 0xffffffff) throw new Error("FILE_TOO_LARGE");
          const checksum = crc32(content);
          const head = new Uint8Array(30 + name.byteLength);
          const view = new DataView(head.buffer);
          u32(view, 0, 0x04034b50); u16(view, 4, 20);
          u16(view, 6, 0x800); u16(view, 8, 0); // UTF-8 and STORE: no re-encoding or compression
          u16(view, 10, zipTime); u16(view, 12, zipDay);
          u32(view, 14, checksum); u32(view, 18, content.byteLength);
          u32(view, 22, content.byteLength); u16(view, 26, name.byteLength); u16(view, 28, 0);
          head.set(name, 30);
          index.push({ name, crc: checksum, size: content.byteLength, offset });
          offset += head.byteLength + content.byteLength;
          controller.enqueue(head);
          controller.enqueue(content);
          return;
        }
        if (!complete) {
          complete = true;
          const centralOffset = offset;
          for (const item of index) {
            const head = new Uint8Array(46 + item.name.byteLength);
            const view = new DataView(head.buffer);
            u32(view, 0, 0x02014b50); u16(view, 4, 20); u16(view, 6, 20);
            u16(view, 8, 0x800); u16(view, 10, 0); u16(view, 12, zipTime); u16(view, 14, zipDay);
            u32(view, 16, item.crc); u32(view, 20, item.size); u32(view, 24, item.size);
            u16(view, 28, item.name.byteLength); u16(view, 30, 0); u16(view, 32, 0);
            u16(view, 34, 0); u16(view, 36, 0); u32(view, 38, 0); u32(view, 42, item.offset);
            head.set(item.name, 46);
            offset += head.byteLength;
            controller.enqueue(head);
          }
          if (index.length > 65535 || offset > 0xffffffff) throw new Error("ZIP_TOO_LARGE");
          const end = new Uint8Array(22);
          const view = new DataView(end.buffer);
          u32(view, 0, 0x06054b50); u16(view, 4, 0); u16(view, 6, 0);
          u16(view, 8, index.length); u16(view, 10, index.length);
          u32(view, 12, offset - centralOffset); u32(view, 16, centralOffset); u16(view, 20, 0);
          controller.enqueue(end);
          controller.close();
        }
      } catch (error) { controller.error(error); }
    },
  });
}

export async function GET(request: NextRequest) {
  try {
    const token = await readTravelSessionToken();
    if (!token) return NextResponse.json({ error: "Inicia sesión con el PIN de Nioli." }, { status: 401 });
    const session = await getTravelSession(token);
    if (session.trip.slug !== "japan-2026") return NextResponse.json({ error: "Este PIN no pertenece a Japón 2026." }, { status: 403 });
    const client = createTravelClient(token);
    const result = await client.from("nioli_lite_pin_snapshots").select("receipts,updated_at").eq("trip_id", session.trip.id).maybeSingle();
    if (result.error) throw result.error;
    if (!result.data || !Array.isArray(result.data.receipts)) {
      return NextResponse.json({ error: "Todavía no existe un respaldo de facturas en Supabase." }, { status: 404 });
    }

    // Storage RLS authorizes only this PIN's trip; never use service_role or public URLs.
    const images: StoredImage[] = [];
    for (let page = 0; page < 20; page++) {
      const listing = await client.storage.from(BUCKET).list(session.trip.id, {
        limit: 100, offset: page * 100, sortBy: { column: "name", order: "asc" },
      });
      if (listing.error) throw listing.error;
      const files = listing.data || [];
      for (const file of files) {
        const match = IMAGE_PATTERN.exec(file.name);
        if (match && file.id) images.push({ name: file.name, id: match[1] });
      }
      if (files.length < 100) break;
      if (page === 19) throw new Error("TOO_MANY_FILES");
    }
    const byId = new Map<string, StoredImage[]>();
    for (const file of images) byId.set(file.id, [...(byId.get(file.id) || []), file]);
    const receipts: Receipt[] = (result.data.receipts as unknown[])
      .filter((item): item is Receipt => !!item && typeof item === "object" && !Array.isArray(item) && typeof (item as Receipt).id === "string")
      .sort((a,b) => readString(a.date).localeCompare(readString(b.date)) || a.id.localeCompare(b.id));
    const linked = new Set<string>();
    const imageFileByReceipt = new Map<string, string>();
    for (const receipt of receipts) {
      if (!ID_PATTERN.test(receipt.id)) continue;
      const image = byId.get(receipt.id)?.[0];
      if (image) {
        linked.add(image.name);
        imageFileByReceipt.set(receipt.id, "fotografias/" + image.name);
      }
    }
    const missing = receipts.filter(r => !imageFileByReceipt.has(r.id)).map(r => ({
      id: r.id, fecha: clean(r.date), tienda: clean(r.title),
      foto_marcada: r.hasPhoto === true,
    }));
    const orphans = images.filter(image => !linked.has(image.name));
    const csvRows = [
      ["fecha","tienda","categoria","importe","moneda","notas","identificador","imagen"],
      ...receipts.map(r => [r.date, r.title, r.category, r.amount, r.currency, r.note, r.id, imageFileByReceipt.get(r.id) || ""]),
    ];
    const csv = "\uFEFF" + csvRows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
    const exportedAt = new Date().toISOString();
    const manifest = {
      exportedAt, tripId: session.trip.id, snapshotUpdatedAt: result.data.updated_at,
      receiptCount: receipts.length, photoCount: images.length, matchedPhotoCount: linked.size,
      missingPhotos: missing, unlinkedImages: orphans.map(file => file.name),
      note: "Archivos exactos de Supabase Storage; si Nioli optimizó la foto antes de subirla, no existe aquí el original de cámara. Los retiros de cajero no son gastos adicionales.",
    };
    const json = JSON.stringify({ ...manifest, receipts }, null, 2);
    const readme = [
      "NIOLI LITE - EXPORTACION DE FACTURAS", "Fecha: " + exportedAt,
      "Facturas: " + receipts.length, "Fotografias en Storage: " + images.length,
      "Sin fotografia: " + missing.length, "Fotografias sin factura: " + orphans.length,
      "Las imagenes se descargaron del bucket privado usando la sesion PIN del viaje.",
      "No se transformaron los archivos en la exportacion. Puede existir optimizacion previa a la subida.",
      "facturas.json: todos los registros originales ordenados cronologicamente y el manifiesto.",
      "facturas.csv: resumen cronologico, con ruta de foto exacta por ID.",
      "estado_imagenes.json: faltantes y archivos sin registro.",
      "Los archivos sin registro se incluyen en imagenes_sin_registro/.",
    ].join("\n") + "\n";
    const entries: Entry[] = [
      { name: "facturas.json", load: async () => utf8.encode(json) },
      { name: "facturas.csv", load: async () => utf8.encode(csv) },
      { name: "estado_imagenes.json", load: async () => utf8.encode(JSON.stringify(manifest, null, 2)) },
      { name: "LEEME.txt", load: async () => utf8.encode(readme) },
      ...images.map(image => ({
        name: linked.has(image.name) ? "fotografias/" + image.name : "imagenes_sin_registro/" + image.name,
        load: async () => {
          const downloaded = await client.storage.from(BUCKET).download(session.trip.id + "/" + image.name);
          if (downloaded.error || !downloaded.data) throw new Error("No se pudo descargar " + image.name);
          return new Uint8Array(await downloaded.data.arrayBuffer());
        },
      })),
    ];
    const date = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Tokyo",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
    return new Response(streamZip(entries), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="nioli-facturas-' + date + '.zip"',
        "Cache-Control": "private, no-store, max-age=0",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
  } catch (error) {
    const value = error instanceof Error ? error.message : "";
    if (value === "UNAUTHENTICATED" || value === "INVALID_SESSION") {
      return NextResponse.json({ error: "La sesión PIN expiró. Inicia sesión nuevamente." }, { status: 401 });
    }
    return NextResponse.json({ error: "No se pudo preparar la exportación. Verifica el respaldo y los permisos de lectura de Storage." }, { status: 502 });
  }
}
