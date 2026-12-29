"use strict";

// Crea archivos .xlsx sin librerias: un .xlsx es un ZIP con archivos XML adentro.

// ---------- ZIP (sin comprimir) ----------
const TABLA_CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (bytes) => {
  let crc = 0xffffffff;
  for (const b of bytes) crc = TABLA_CRC[(crc ^ b) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

function crearZip(archivos) {
  const codificar = new TextEncoder();
  const locales = [];
  const indice = [];
  let posicion = 0;
  for (const [ruta, texto] of archivos) {
    const nombre = codificar.encode(ruta);
    const datos = codificar.encode(texto);
    // Campos comunes: version, UTF-8, sin compresion, hora y fecha fijas (1/ene/2000), CRC y tamanos.
    const comun = new DataView(new ArrayBuffer(26));
    [[0, 20], [2, 0x800], [4, 0], [6, 0], [8, 0x2821]].forEach(([en, v]) => comun.setUint16(en, v, true));
    [[10, crc32(datos)], [14, datos.length], [18, datos.length]].forEach(([en, v]) => comun.setUint32(en, v, true));
    comun.setUint16(22, nombre.length, true);
    const firma = (...bytes) => Uint8Array.from([0x50, 0x4b, ...bytes]);
    locales.push(firma(3, 4), comun.buffer, nombre, datos);
    const resto = new DataView(new ArrayBuffer(14)); // comentario, disco y atributos en cero
    resto.setUint32(10, posicion, true);
    indice.push(firma(1, 2, 20, 0), comun.buffer, resto.buffer, nombre);
    posicion += 30 + nombre.length + datos.length;
  }
  const largoIndice = archivos.reduce((n, [ruta]) => n + 46 + codificar.encode(ruta).length, 0);
  const fin = new DataView(new ArrayBuffer(22));
  fin.setUint32(0, 0x06054b50, true);
  fin.setUint16(8, archivos.length, true);
  fin.setUint16(10, archivos.length, true);
  fin.setUint32(12, largoIndice, true);
  fin.setUint32(16, posicion, true);
  return new Blob([...locales, ...indice, fin.buffer],
    { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

// ---------- Libro ----------
const escaparXml = (texto) => String(texto)
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// Posicion de cada estilo en styles.xml (cellXfs).
const ESTILO = { texto: 0, encabezado: 1, pesos: 2, numero: 3, porcentaje: 4, fecha: 5, total: 6 };
const ESTILOS_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/><numFmt numFmtId="166" formatCode="dd/mm/yyyy"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF373F47"/></patternFill></fill></fills>
<borders count="2"><border/><border><left/><right/><top style="thin"><color rgb="FF373F47"/></top><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
${[164, 0, 10, 166].map((n) => `<xf numFmtId="${n}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("")}
<xf numFmtId="164" fontId="2" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/></cellXfs>
</styleSheet>`;

const letraColumna = (i) => (i < 26 ? "" : String.fromCharCode(64 + Math.floor(i / 26))) + String.fromCharCode(65 + (i % 26));
const diaExcel = (iso) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 864e5 + 25569;

function celdaXml(ref, valor, tipo) {
  if (valor === null || valor === undefined || valor === "") return "";
  if (tipo === "fecha") valor = diaExcel(valor);
  return typeof valor === "number" && Number.isFinite(valor)
    ? `<c r="${ref}" s="${ESTILO[tipo]}"><v>${valor}</v></c>`
    : `<c r="${ref}" s="${ESTILO.texto}" t="inlineStr"><is><t xml:space="preserve">${escaparXml(valor)}</t></is></c>`;
}

// hoja: { nombre, columnas: [{ titulo, ancho, tipo, dato: (x) => valor, total }], datos }
function hojaXml({ columnas, datos }) {
  const filas = [columnas.map((c, i) =>
    `<c r="${letraColumna(i)}1" s="${ESTILO.encabezado}" t="inlineStr"><is><t>${escaparXml(c.titulo)}</t></is></c>`).join("")];
  datos.forEach((x, n) => filas.push(columnas.map((c, i) =>
    celdaXml(`${letraColumna(i)}${n + 2}`, c.dato(x), c.tipo || "texto")).join("")));
  const ultima = datos.length + 1;
  if (datos.length && columnas.some((c) => c.total)) {
    // SUBTOTAL 109: al filtrar en Excel, suma solo lo que se ve.
    filas.push(columnas.map((c, i) => {
      const letra = letraColumna(i);
      if (!c.total) return "";
      const suma = datos.reduce((s, x) => s + (c.dato(x) || 0), 0);
      return `<c r="${letra}${ultima + 1}" s="${ESTILO.total}"><f>SUBTOTAL(109,${letra}2:${letra}${ultima})</f><v>${suma}</v></c>`;
    }).join(""));
  }
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${columnas.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.ancho || 14}" customWidth="1"/>`).join("")}</cols>
<sheetData>${filas.map((f, n) => `<row r="${n + 1}"${n ? "" : ' ht="32" customHeight="1"'}>${f}</row>`).join("")}</sheetData>
<autoFilter ref="A1:${letraColumna(columnas.length - 1)}${ultima}"/></worksheet>`;
}

function crearExcel(hojas) {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const oficina = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const paquete = "http://schemas.openxmlformats.org/package/2006";
  const tipo = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return crearZip([
    ["[Content_Types].xml", `${xml}<Types xmlns="${paquete}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${tipo}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${tipo}.styles+xml"/>${hojas.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${tipo}.worksheet+xml"/>`).join("")}</Types>`],
    ["_rels/.rels", `${xml}<Relationships xmlns="${paquete}/relationships"><Relationship Id="rId1" Type="${oficina}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${xml}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${oficina}"><sheets>${hojas.map((h, i) => `<sheet name="${escaparXml(h.nombre)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${xml}<Relationships xmlns="${paquete}/relationships">${hojas.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${oficina}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${hojas.length + 1}" Type="${oficina}/styles" Target="styles.xml"/></Relationships>`],
    ["xl/styles.xml", ESTILOS_XML],
    ...hojas.map((h, i) => [`xl/worksheets/sheet${i + 1}.xml`, hojaXml(h)]),
  ]);
}

function descargarExcel(nombre, hojas) {
  const enlace = document.createElement("a");
  enlace.href = URL.createObjectURL(crearExcel(hojas));
  enlace.download = `${nombre.replace(/[^\w-]+/g, "_")}.xlsx`;
  enlace.click();
  setTimeout(() => URL.revokeObjectURL(enlace.href), 60000);
}

// ---------- Hojas con los datos de las facturas (para el contador) ----------
function hojasDeFacturas(facturas) {
  const enPesos = facturas.every((f) => f.moneda === "MXN");
  const suma = (f, campo) => f.conceptos.reduce((s, c) => s + c[campo], 0);
  const dinero = (titulo, dato) => ({ titulo, tipo: "pesos", dato, total: enPesos }); // no se suman monedas distintas
  const moneda = enPesos ? [] : [
    { titulo: "Moneda", ancho: 10, dato: (f) => f.moneda },
    { titulo: "Tipo de cambio", tipo: "numero", dato: (f) => f.tipoCambio },
    { titulo: "Total en pesos", ancho: 16, tipo: "pesos", total: true, dato: (f) => f.total * f.tipoCambio },
  ];
  const deFactura = [
    { titulo: "Fecha", ancho: 12, tipo: "fecha", dato: (f) => f.fechaHora },
    { titulo: "Folio", dato: (f) => f.folio },
    { titulo: "Proveedor", ancho: 46, dato: (f) => f.proveedor },
    { titulo: "RFC del proveedor", ancho: 17, dato: (f) => f.rfcProveedor },
  ];
  const resumen = {
    nombre: "Facturas",
    datos: facturas,
    columnas: [
      ...deFactura,
      { titulo: "Folio fiscal", ancho: 40, dato: (f) => f.uuid },
      dinero("Subtotal", (f) => f.subtotal),
      dinero("Descuento", (f) => suma(f, "descuento")),
      dinero("IVA", (f) => suma(f, "importeIva")),
      dinero("IEPS", (f) => suma(f, "importeIeps")),
      dinero("Retenciones", (f) => suma(f, "retenciones")),
      dinero("Total", (f) => f.total),
      ...moneda,
    ],
  };
  const detalle = {
    nombre: "Detalle",
    datos: facturas.flatMap((f) => f.conceptos.map((c) => ({ f, c }))),
    columnas: [
      ...deFactura.map((col) => ({ ...col, dato: ({ f }) => col.dato(f) })),
      { titulo: "Clave", ancho: 12, dato: ({ c }) => c.clave },
      { titulo: "Producto", ancho: 46, dato: ({ c }) => c.descripcion },
      { titulo: "Clave SAT", ancho: 12, dato: ({ c }) => c.claveProdServ },
      { titulo: "Cantidad", ancho: 11, tipo: "numero", dato: ({ c }) => c.cantidad },
      { titulo: "Unidad", ancho: 11, dato: ({ c }) => c.unidad },
      { titulo: "Valor unitario", tipo: "pesos", dato: ({ c }) => c.valorUnitario },
      dinero("Importe", ({ c }) => c.importe),
      dinero("Descuento", ({ c }) => c.descuento),
      { titulo: "Tasa IVA", ancho: 10, tipo: "porcentaje", dato: ({ c }) => c.tasaIva },
      dinero("IVA", ({ c }) => c.importeIva),
      dinero("IEPS", ({ c }) => c.importeIeps),
      dinero("Retenciones", ({ c }) => c.retenciones),
      dinero("Total", ({ c }) => c.pagado),
      ...moneda.slice(0, 2).map((col) => ({ ...col, dato: ({ f }) => col.dato(f) })),
    ],
  };
  return [resumen, detalle];
}
