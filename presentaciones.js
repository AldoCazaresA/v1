"use strict";

// Como se vende cada producto: tal como viene en la factura, por pieza (cajas)
// o por kilo y medio kilo (bultos).
//
// La factura no trae el contenido en un campo; solo aparece en la descripcion
// ("C/20", "10/40G", "20KG") y es ambiguo: "SABRITAS 10/42G" ya trae precio por
// bolsa y "CHARRONES 10/40G" trae el precio de las 10. Por eso solo se divide
// cuando hay una senal clara; lo dudoso se deja igual y se marca para revisar.

const MIN_PIEZAS = 5;             // "2/75G" o "C/4" son paquetes que se venden completos
const MIN_KILOS_BULTO = 5;
const PRECIO_GRAMO_MAXIMO = 0.6;  // mas de $600 el kilo: el precio es de la caja, no de una pieza
const SAT_DULCES = "501618";      // ClaveProdServ de dulces y chocolates

const PESO = String.raw`(\d+(?:\.\d+)?)\s*(KGS?|KILOS?|K|GRS?|G|ML|LTS?|L)\b`;
const RE_FRACCION = new RegExp(String.raw`(?:^|\s)(\d+)\/\s*${PESO}`, "i");       // 10/40G
const RE_CON = new RegExp(String.raw`\bC\/\s*(\d+)(?:\+(\d+))?(?:.*?\s${PESO})?`, "i"); // C/20 177G
const RE_DE = new RegExp(String.raw`\b(\d+)\s+DE\s+${PESO}`, "i");                // 10 DE 34G
const RE_KILOS = /(?:^|\s)(\d+(?:\.\d+)?)\s*(?:KGS?|KILOS?|K)\b/i;                // 22.68 KG

const enGramos = (cantidad, unidad) =>
  cantidad ? Number(cantidad) * (/^(K|L)/i.test(unidad) ? 1000 : 1) : 0;

function leerPiezas(descripcion) {
  let m = RE_FRACCION.exec(descripcion) || RE_DE.exec(descripcion);
  if (m) return { piezas: Number(m[1]), gramos: enGramos(m[2], m[3]), escritura: "fraccion" };
  m = RE_CON.exec(descripcion);
  if (m) return { piezas: Number(m[1]) + Number(m[2] || 0), gramos: enGramos(m[3], m[4]), escritura: "con" };
  return null;
}

// Devuelve { modo, contenido, revisar, sugerencia }.
function detectarPresentacion(c) {
  const igual = { modo: "igual", contenido: 1, revisar: false, sugerencia: null };
  const dividir = (modo, contenido) => ({ modo, contenido, revisar: false, sugerencia: null });
  const dudoso = (modo, contenido) => ({ ...igual, revisar: true, sugerencia: { modo, contenido } });

  if (c.claveUnidad === "KGM") return igual; // ya viene por kilo
  const esBulto = c.claveUnidad === "XSA" || /^(BUL|BTO|SAC|COST)/i.test(c.unidad);
  const esCaja = c.claveUnidad === "XBX" || /^(CJA|CAJ|EXH)/i.test(c.unidad);

  const lectura = leerPiezas(c.descripcion);
  if (lectura && lectura.piezas >= MIN_PIEZAS) {
    const { piezas, gramos, escritura } = lectura;
    if (esCaja || esBulto) return dividir("pieza", piezas);
    if (gramos && c.valorUnitario / gramos > PRECIO_GRAMO_MAXIMO) return dividir("pieza", piezas);
    // Se compraron 10, 20, 60... de "10/42G": la factura ya cobra por pieza.
    if (c.cantidad % piezas === 0) return igual;
    // "C/8 340G" con precio normal por gramo: es un paquete (pan, mantecadas).
    if (gramos && escritura === "con") return igual;
    if (!gramos && c.claveProdServ.startsWith(SAT_DULCES)) return dividir("pieza", piezas);
    return dudoso("pieza", piezas);
  }

  const kilos = Number(RE_KILOS.exec(c.descripcion)?.[1] || 0);
  if (kilos >= MIN_KILOS_BULTO) return esBulto ? dividir("kilo", kilos) : dudoso("kilo", kilos);
  if (esBulto) return dudoso("kilo", null);
  if (esCaja) return dudoso("pieza", null);
  return igual;
}

// ---------- Correcciones del usuario (se guardan en este navegador) ----------
const ALMACEN = "iguana.presentaciones";
let correcciones = {};
try {
  correcciones = JSON.parse(localStorage.getItem(ALMACEN)) || {};
} catch {
  correcciones = {};
}

// Incluye la descripcion: si el proveedor cambia "C/20" por "C/24", se vuelve a evaluar.
const llaveProducto = (c) => JSON.stringify([c.rfcProveedor, c.clave, c.descripcion]);

function presentacionDe(c) {
  const llave = llaveProducto(c);
  return Object.hasOwn(correcciones, llave)
    ? { ...correcciones[llave], revisar: false, sugerencia: null }
    : detectarPresentacion(c);
}

// Devuelve false si el navegador no permitio guardar (la correccion sigue vigente en pantalla).
function guardarPresentacion(c, datos) {
  correcciones[llaveProducto(c)] = datos;
  try {
    localStorage.setItem(ALMACEN, JSON.stringify(correcciones));
    return true;
  } catch {
    return false;
  }
}

// ---------- Merma ----------
// Solo en lo que se compra por kilo. Se guardan los kilos comprados y los que quedaron
// limpios para vender, tal como se pesaron.
const admiteMerma = (c) => c.claveUnidad === "KGM";
const mermaDe = ({ comprados, vendibles }) => (comprados > 0 && vendibles > 0 ? 1 - vendibles / comprados : 0);
const faltaMerma = (c, presentacion) => admiteMerma(c) && !presentacion.vendibles;

// ---------- Renglones de venta ----------
const NOMBRES_UNIDAD = {
  PZA: "Pieza", KG: "Kilo", PAQ: "Paquete", CJA: "Caja", BUL: "Bulto", EXH: "Exhibidor", BSA: "Bolsa",
};

// Cada renglon indica entre cuanto se divide el ValorUnitario de la factura.
function renglonesDeVenta(c, { modo, contenido }) {
  if (modo === "pieza") return [{ venta: "Pieza", divisor: contenido }];
  if (modo === "kilo") {
    return [{ venta: "Kilo", divisor: contenido }, { venta: "Medio kilo", divisor: contenido * 2 }];
  }
  // La factura dice "PZA" aunque sea una caja de 24: "Completo" evita leerlo como precio por pieza.
  const unidad = c.unidad.toUpperCase();
  const venta = unidad === "PZA" && detectarPresentacion(c).revisar ? "Completo" : NOMBRES_UNIDAD[unidad];
  return [{ venta: venta || c.unidad || "Unidad", divisor: 1 }];
}
