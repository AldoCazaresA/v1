"use strict";

// ---------- Reglas del negocio ----------
const CARGO_COSTO = 0.06;                    // se suma al ValorUnitario de la factura
const UTILIDADES = [0.30, 0.40, 0.50, 0.60]; // se suman al Costo Total

// ---------- Opciones de la lista (se recuerdan en este navegador) ----------
const ALMACEN_OPCIONES = "iguana.opciones";
const opciones = { redondear: false, ieps: false };
try {
  Object.assign(opciones, JSON.parse(localStorage.getItem(ALMACEN_OPCIONES)));
} catch { /* se quedan apagadas */ }

const facturaTraeIeps = () => factura.conceptos.some((c) => c.importeIeps > 0);
const mostrarIeps = () => opciones.ieps && facturaTraeIeps();

const columnasPrecios = () => [
  "Producto", "Se vende por", "Costo Unitario", ...(mostrarIeps() ? ["IEPS"] : []), "IVA", "Costo Total",
  ...UTILIDADES.map((u) => `Porcentaje de utilidad ${Math.round(u * 100)}%`),
];

// Redondea a centavos; toFixed(6) limpia el error de punto flotante.
const centavos = (n) => Math.round(Number((n * 100).toFixed(6))) / 100;
// Hacia arriba, de 50 en 50 centavos.
const redondearPrecio = (n) => Math.ceil(Number((n * 2).toFixed(6))) / 2;

// Cada importe se redondea al calcularse, para que la tabla cuadre a la vista.
// divisor: piezas o kilos entre los que se reparte el ValorUnitario de la factura.
// merma: parte del peso que no se vende (0.15 = 15%); su costo se reparte en lo que si se vende.
function calcularPrecios(concepto, divisor = 1, merma = 0) {
  const factor = (1 + CARGO_COSTO) / (divisor * (1 - merma));
  const producto = centavos(concepto.valorUnitario * factor);
  const maquila = centavos((concepto.maquila?.valorUnitario || 0) * factor);
  const costoUnitario = centavos(producto + maquila);
  // El IEPS es el que cobro la factura, sin el cargo del 6%. El IVA tambien se cobra sobre el IEPS.
  const ieps = opciones.ieps && concepto.importeIeps
    ? centavos(concepto.importeIeps / concepto.cantidad / (divisor * (1 - merma))) : 0;
  const iva = centavos((producto + ieps) * concepto.tasaIva + maquila * (concepto.maquila?.tasaIva || 0));
  const costoTotal = centavos(costoUnitario + ieps + iva);
  const precios = UTILIDADES.map((u) => centavos(costoTotal * (1 + u)))
    .map((p) => (opciones.redondear ? redondearPrecio(p) : p));
  return { costoUnitario, ieps, iva, costoTotal, precios };
}

// Quita cargos que no son productos (ClaveUnidad ACT: comisiones, gastos
// administrativos) y renglones repetidos que darian exactamente el mismo precio.
function productosParaPrecio(conceptos) {
  const vistos = new Set();
  const productos = [];
  const cargos = [];
  let repetidos = 0;
  let maquilas = 0;
  for (const c of conceptos) {
    if (c.claveUnidad === "ACT") {
      cargos.push(c.descripcion);
      continue;
    }
    if (c.asignada) { // ya va sumada al costo de su carne
      maquilas++;
      continue;
    }
    const llave = JSON.stringify([c.clave, c.descripcion, c.unidad, c.valorUnitario, c.tasaIva, c.tasasIeps, c.maquila]);
    if (vistos.has(llave)) {
      repetidos++;
      continue;
    }
    vistos.add(llave);
    productos.push(c);
  }
  return { productos, cargos, repetidos, maquilas };
}

// ---------- Lectura del XML (CFDI) ----------
const hijos = (nodo, nombre) =>
  nodo ? [...nodo.children].filter((n) => n.localName === nombre) : [];

function decodificar(buffer) {
  const inicio = new TextDecoder("latin1").decode(buffer.slice(0, 200));
  const declarada = /encoding=["']([\w-]+)["']/i.exec(inicio);
  try {
    return new TextDecoder(declarada ? declarada[1] : "utf-8").decode(buffer);
  } catch {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

function numero(nodo, atributo) {
  const texto = nodo.getAttribute(atributo);
  const valor = Number(texto);
  if (!texto || !Number.isFinite(valor)) {
    const nombre = nodo.getAttribute("Descripcion") || "sin descripción";
    throw new Error(`El producto "${nombre}" no tiene un dato válido en ${atributo}.`);
  }
  return valor;
}

// El proveedor cobra la maquila en el renglon que sigue a la carne, con los mismos kilos.
const esMaquila = (c) => /^MAQUILA\b/i.test(c.descripcion);
function asignarMaquila(conceptos) {
  conceptos.forEach((c, i) => {
    const siguiente = conceptos[i + 1];
    if (c.claveUnidad !== "KGM" || esMaquila(c) || !siguiente || !esMaquila(siguiente) ||
      siguiente.cantidad !== c.cantidad) return;
    c.maquila = { valorUnitario: siguiente.valorUnitario, tasaIva: siguiente.tasaIva };
    siguiente.asignada = true;
  });
}

function leerFactura(texto) {
  const xml = new DOMParser().parseFromString(texto, "application/xml");
  if (xml.getElementsByTagName("parsererror").length) {
    throw new Error("El archivo está dañado o no es un XML válido.");
  }
  const raiz = xml.documentElement;
  if (raiz.localName !== "Comprobante") {
    throw new Error("Este XML no es una factura (CFDI).");
  }
  const tipo = raiz.getAttribute("TipoDeComprobante");
  if (tipo && tipo !== "I") {
    throw new Error("Este XML no es una factura de compra; puede ser una nota de crédito, un pago o un traslado.");
  }

  const emisor = hijos(raiz, "Emisor")[0];
  const sumaImportes = (nodos) => nodos.reduce((suma, n) => suma + Number(n.getAttribute("Importe") || 0), 0);
  const conceptos = hijos(hijos(raiz, "Conceptos")[0], "Concepto").map((c) => {
    const impuestos = hijos(c, "Impuestos")[0];
    const traslados = hijos(hijos(impuestos, "Traslados")[0], "Traslado");
    const retenciones = hijos(hijos(impuestos, "Retenciones")[0], "Retencion");
    const descuento = Number(c.getAttribute("Descuento") || 0);
    const iva = traslados.find((t) => t.getAttribute("Impuesto") === "002");
    return {
      rfcProveedor: emisor?.getAttribute("Rfc") || "",
      clave: c.getAttribute("NoIdentificacion") || "",
      claveProdServ: c.getAttribute("ClaveProdServ") || "",
      descripcion: c.getAttribute("Descripcion") || "",
      cantidad: numero(c, "Cantidad"),
      claveUnidad: c.getAttribute("ClaveUnidad") || "",
      unidad: c.getAttribute("Unidad") || c.getAttribute("ClaveUnidad") || "",
      valorUnitario: numero(c, "ValorUnitario"),
      importe: numero(c, "Importe"),
      tasaIva: Number(iva?.getAttribute("TasaOCuota") || 0), // sin tasa = exento
      tasasIeps: traslados.filter((t) => t.getAttribute("Impuesto") === "003").map((t) => t.getAttribute("TasaOCuota")),
      tieneDescuento: descuento > 0,
      descuento,
      importeIva: sumaImportes(traslados.filter((t) => t.getAttribute("Impuesto") === "002")),
      importeIeps: sumaImportes(traslados.filter((t) => t.getAttribute("Impuesto") === "003")),
      retenciones: sumaImportes(retenciones),
      pagado: numero(c, "Importe") - descuento + sumaImportes(traslados) - sumaImportes(retenciones),
    };
  });
  if (!conceptos.length) throw new Error("La factura no contiene productos.");
  asignarMaquila(conceptos);

  const fechaHora = raiz.getAttribute("Fecha") || "";
  if (!/^\d{4}-\d{2}-\d{2}/.test(fechaHora)) throw new Error("La factura no tiene una fecha válida.");
  const timbre = hijos(raiz, "Complemento").flatMap((c) => hijos(c, "TimbreFiscalDigital"))[0];
  const uuid = timbre?.getAttribute("UUID")?.toUpperCase() || "";
  const rfcProveedor = emisor?.getAttribute("Rfc") || "";
  const folio = [raiz.getAttribute("Serie"), raiz.getAttribute("Folio")].filter(Boolean).join("-");

  return {
    // El folio fiscal es unico; sirve para no contar dos veces la misma factura.
    id: uuid || [rfcProveedor, folio, fechaHora, raiz.getAttribute("Total")].join("|"),
    uuid,
    folio,
    fechaHora,
    fecha: fechaHora.slice(0, 10).split("-").reverse().join("/"),
    rfcProveedor,
    tipoCambio: Number(raiz.getAttribute("TipoCambio")) || 1,
    moneda: raiz.getAttribute("Moneda") || "MXN",
    subtotal: Number(raiz.getAttribute("SubTotal") || 0),
    total: Number(raiz.getAttribute("Total") || 0),
    proveedor: emisor?.getAttribute("Nombre") || "Sin nombre",
    conceptos,
  };
}

// ---------- Pantalla ----------
const $ = (id) => document.getElementById(id);
const formatoPesos = new Intl.NumberFormat("es-MX", { style: "currency", currency: "MXN" });
const formatoCantidad = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 3 });
const pesos = (n) => formatoPesos.format(n);
const porcentaje = (n) => `${formatoCantidad.format(n * 100)}%`;

let factura = null;
let productos = [];
let filasPrecios = []; // solo las visibles: es lo que se imprime y va al PDF

function celda(texto, clase, etiqueta = "td") {
  const el = document.createElement(etiqueta);
  el.textContent = texto;
  if (clase) el.className = clase;
  return el;
}

// En el celular cada fila se ve como tarjeta y el titulo de la columna va junto al dato.
function llenarTabla(id, filas) {
  const titulos = [...$(id).tHead.rows[0].cells].map((th) => th.textContent.replace("Porcentaje de utilidad", "Utilidad"));
  $(id).tBodies[0].replaceChildren(...filas.map((celdas) => {
    const tr = document.createElement("tr");
    celdas.forEach((td, i) => { td.dataset.titulo = titulos[i]; });
    tr.append(...celdas);
    return tr;
  }));
}

function mostrarMensaje(id, texto) {
  $(id).textContent = texto;
  $(id).hidden = !texto;
}

function avisosDeFactura({ conceptos, moneda }) {
  const avisos = [];
  const ieps = conceptos.filter((c) => c.importeIeps > 0).length;
  const descuentos = conceptos.filter((c) => c.tieneDescuento).length;
  if (ieps) avisos.push(`${ieps} producto(s) traen IEPS. Para sumarlo al Costo Total, activa «Incluir IEPS» en los precios de venta.`);
  if (descuentos) avisos.push(`${descuentos} producto(s) traen descuento; el cálculo usa el Valor Unitario sin descuento.`);
  if (moneda !== "MXN") avisos.push(`La factura está en ${moneda}, no en pesos; los importes no se convierten.`);
  return avisos.join(" ");
}

function mostrarFactura() {
  $("factura-folio").textContent = factura.folio;
  const datos = [
    ["Proveedor", factura.proveedor],
    ["Fecha", factura.fecha],
    ["Renglones", factura.conceptos.length],
    ["Subtotal", pesos(factura.subtotal)],
    ["Total", pesos(factura.total)],
  ];
  $("factura-datos").replaceChildren(...datos.map(([nombre, valor]) => {
    const grupo = document.createElement("div");
    grupo.append(celda(nombre, "", "dt"), celda(valor, "", "dd"));
    return grupo;
  }));
  mostrarMensaje("factura-aviso", avisosDeFactura(factura));
  llenarOpciones("factura-unidad", [...new Set(factura.conceptos.map((c) => c.unidad))].sort());
  for (const id of ["factura-iva", "precios-iva"]) {
    const tasas = [...new Set(factura.conceptos.map((c) => c.tasaIva))].sort((a, b) => a - b);
    llenarOpciones(id, tasas, porcentaje);
  }
  for (const id of ["factura-buscar", "precios-buscar", "precios-venta"]) $(id).value = "";
  filtrarFactura();
  $("seccion-factura").hidden = false;
}

// ---------- Buscador y filtros ----------
const simplificar = (texto) => texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Encuentra el producto si contiene todas las palabras, sin importar orden, acentos o mayusculas.
function coincide(concepto, busqueda) {
  const texto = simplificar(`${concepto.clave} ${concepto.descripcion}`);
  return simplificar(busqueda).split(/\s+/).every((palabra) => texto.includes(palabra));
}

const cumple = (id, valor) => $(id).value === "" || $(id).value === String(valor);

function llenarOpciones(id, valores, formato = String) {
  $(id).replaceChildren(new Option("Todos", ""), ...valores.map((v) => new Option(formato(v), v)));
}

function filaVacia(columnas) {
  const td = celda("Ningún producto coincide con la búsqueda.", "vacia");
  td.colSpan = columnas;
  return [td];
}

function filtrarFactura() {
  const visibles = factura.conceptos.filter((c) =>
    coincide(c, $("factura-buscar").value) && cumple("factura-unidad", c.unidad) && cumple("factura-iva", c.tasaIva));
  $("factura-conteo").textContent = `${visibles.length} de ${factura.conceptos.length} renglones`;
  llenarTabla("tabla-factura", visibles.length ? visibles.map((c) => [
    celda(c.clave),
    celda(c.descripcion),
    celda(formatoCantidad.format(c.cantidad), "num"),
    celda(c.unidad),
    celda(pesos(c.valorUnitario), "num"),
    celda(pesos(c.importe), "num"),
    celda(porcentaje(c.tasaIva), "num"),
  ]) : [filaVacia(7)]);
}

const referencia = () =>
  [factura.folio && `Factura ${factura.folio}`, factura.proveedor, factura.fecha].filter(Boolean).join(" · ");

function mostrarPrecios() {
  const resultado = productosParaPrecio(factura.conceptos);
  productos = resultado.productos;

  const avisos = [];
  if (resultado.cargos.length) avisos.push(`No se incluyen cargos que no son productos: ${resultado.cargos.join(", ")}.`);
  if (resultado.repetidos) avisos.push(`Se unieron ${resultado.repetidos} renglones repetidos con el mismo precio.`);
  if (resultado.maquilas) avisos.push(`La maquila se sumó al costo de la carne (${resultado.maquilas} renglones).`);
  mostrarMensaje("precios-aviso", avisos.join(" "));

  mostrarOpciones();
  filtrarPrecios();
  $("seccion-precios").hidden = false;
  $("seccion-precios").scrollIntoView({ behavior: "smooth" });
}

function celdaVenta({ venta, concepto, presentacion }, esPrimera) {
  const td = celda(venta, "venta");
  if (!esPrimera) return td;
  const texto = presentacion.revisar ? "Revisar" : faltaMerma(concepto, presentacion) ? "Poner merma" : "Cambiar";
  const boton = celda(texto,
    `enlace no-imprimir${presentacion.revisar ? " revisar" : ""}`, "button");
  boton.type = "button";
  boton.setAttribute("aria-label", `${boton.textContent} cómo se vende ${concepto.descripcion}`);
  boton.addEventListener("click", () => abrirDialogo(concepto, presentacion));
  td.append(boton);
  return td;
}

// Un producto puede venderse de varias formas (kilo y medio kilo): una fila por cada una.
function filasDeVenta(concepto) {
  const presentacion = presentacionDe(concepto);
  const merma = mermaDe(presentacion);
  return renglonesDeVenta(concepto, presentacion).map(({ venta, divisor }) =>
    ({ concepto, presentacion, merma, venta, ...calcularPrecios(concepto, divisor, merma) }));
}

function celdaProducto({ concepto, merma }, esPrimera) {
  const td = celda(concepto.descripcion);
  const incluye = [
    merma && `merma de ${formatoCantidad.format(centavos(merma * 100))}%`,
    concepto.maquila && `maquila de ${pesos(concepto.maquila.valorUnitario)} por kilo`,
  ].filter(Boolean);
  if (esPrimera && incluye.length) td.append(celda(`Incluye ${incluye.join(" y ")}`, "no-imprimir", "small"));
  return td;
}

function mostrarOpciones() {
  const trae = facturaTraeIeps();
  $("opcion-redondear").checked = opciones.redondear;
  $("opcion-ieps").checked = opciones.ieps && trae;
  $("opcion-ieps").disabled = !trae;
  $("opcion-ieps-nota").textContent = trae ? "" : " (esta factura no trae)";
}

function cambiarOpcion(nombre, valor) {
  opciones[nombre] = valor;
  try {
    localStorage.setItem(ALMACEN_OPCIONES, JSON.stringify(opciones));
  } catch { /* la opcion sigue vigente hasta cerrar la pagina */ }
  filtrarPrecios();
}

function filtrarPrecios() {
  const todas = productos.flatMap(filasDeVenta);
  const venta = $("precios-venta").value;
  filasPrecios = todas.filter(({ concepto, presentacion }) =>
    coincide(concepto, $("precios-buscar").value) && cumple("precios-iva", concepto.tasaIva) &&
    (venta === "revisar" ? presentacion.revisar :
      venta === "sin-merma" ? faltaMerma(concepto, presentacion) :
      cumple("precios-venta", presentacion.modo)));

  const sinMerma = new Set(todas.filter((f) => faltaMerma(f.concepto, f.presentacion)).map((f) => f.concepto)).size;
  $("precios-venta").querySelector("[value=sin-merma]").textContent = `Por kilo, sin merma (${sinMerma})`;
  const porRevisar = new Set(todas.filter((f) => f.presentacion.revisar).map((f) => f.concepto)).size;
  $("precios-venta").querySelector("[value=revisar]").textContent = `Por revisar (${porRevisar})`;
  $("revisar-texto").textContent = porRevisar === 1
    ? "1 producto podría venderse por pieza o por kilo, pero la factura no lo deja claro."
    : `${porRevisar} productos podrían venderse por pieza o por kilo, pero la factura no lo deja claro.`;
  $("precios-revisar").hidden = !porRevisar;

  const filtrada = filasPrecios.length < todas.length;
  $("precios-conteo").textContent = `${filasPrecios.length} de ${todas.length} precios` +
    (filtrada ? " · se imprime solo lo que ves" : "");
  $("precios-referencia").textContent = referencia();
  $("imprimir").disabled = $("descargar").disabled = $("precios-excel").disabled = !filasPrecios.length;

  const columnas = columnasPrecios();
  $("tabla-precios").tHead.rows[0].replaceChildren(
    ...columnas.map((titulo, i) => celda(titulo, i > 1 ? "num" : "", "th")));
  $("tabla-precios").classList.toggle("con-ieps", mostrarIeps());
  llenarTabla("tabla-precios", filasPrecios.length ? filasPrecios.map((f, i) => [
    celdaProducto(f, filasPrecios[i - 1]?.concepto !== f.concepto),
    celdaVenta(f, filasPrecios[i - 1]?.concepto !== f.concepto),
    celda(pesos(f.costoUnitario), "num"),
    ...(mostrarIeps() ? [celda(pesos(f.ieps), "num")] : []),
    celda(pesos(f.iva), "num"),
    celda(pesos(f.costoTotal), "num"),
    ...f.precios.map((p) => celda(pesos(p), "num precio")),
  ]) : [filaVacia(columnas.length)]);
}

// ---------- Ventana para corregir como se vende un producto ----------
let enDialogo = null;
const modoElegido = () => $("dialogo-form").elements.modo.value;

function abrirDialogo(concepto, presentacion) {
  enDialogo = concepto;
  const inicial = presentacion.sugerencia || presentacion;
  $("dialogo-producto").textContent = concepto.descripcion;
  $("dialogo-compra").textContent =
    `En la factura: ${formatoCantidad.format(concepto.cantidad)} ${concepto.unidad} a ${pesos(concepto.valorUnitario)} cada uno`;
  $("dialogo-form").elements.modo.value = inicial.modo;
  $("dialogo-contenido").value = inicial.modo === "igual" ? "" : inicial.contenido ?? "";
  $("dialogo-merma").hidden = $("dialogo-merma").disabled = !admiteMerma(concepto);
  $("merma-comprados").value = presentacion.comprados ?? concepto.cantidad;
  $("merma-vendibles").value = presentacion.vendibles ?? "";
  actualizarDialogo();
  $("dialogo").showModal();
}

function datosDelDialogo() {
  const modo = modoElegido();
  const datos = { modo, contenido: modo === "igual" ? 1 : Number($("dialogo-contenido").value) };
  if (admiteMerma(enDialogo) && $("merma-vendibles").value !== "") {
    datos.comprados = Number($("merma-comprados").value);
    datos.vendibles = Number($("merma-vendibles").value);
  }
  return datos;
}

function actualizarDialogo() {
  const modo = modoElegido();
  const campo = $("dialogo-contenido");
  $("dialogo-campo").hidden = modo === "igual";
  campo.disabled = modo === "igual"; // deshabilitado no estorba al validar
  campo.step = modo === "pieza" ? "1" : "any";
  campo.min = modo === "pieza" ? "1" : "0.001";
  $("dialogo-pregunta").textContent = modo === "kilo" ? "¿Cuántos kilos trae?" : "¿Cuántas piezas trae?";

  $("merma-vendibles").max = $("merma-comprados").value;
  $("merma-comprados").required = $("merma-vendibles").value !== "";

  const datos = datosDelDialogo();
  const valido = $("dialogo-form").checkValidity();
  const merma = mermaDe(datos);
  $("merma-resultado").textContent = !valido || !datos.vendibles ? "" :
    `Merma: ${formatoCantidad.format(centavos(merma * 100))}%. Se usará también en tus próximas facturas de este producto.`;
  $("dialogo-resultado").textContent = valido
    ? renglonesDeVenta(enDialogo, datos)
      .map((r) => `${r.venta}: costo total ${pesos(calcularPrecios(enDialogo, r.divisor, merma).costoTotal)}`).join(" · ")
    : "Revisa los datos para ver el costo.";
}

function guardarDialogo() {
  const guardado = guardarPresentacion(enDialogo, datosDelDialogo());
  mostrarMensaje("error", guardado ? "" :
    "El navegador no permitió guardar el cambio; se perderá al cerrar la página.");
  filtrarPrecios();
}

async function cargarArchivo(archivo) {
  // Se limpia primero: si el archivo nuevo falla, no deben quedar datos del anterior.
  factura = null;
  productos = [];
  filasPrecios = [];
  $("seccion-factura").hidden = true;
  $("seccion-precios").hidden = true;
  mostrarMensaje("error", "");
  $("carga-titulo").textContent = archivo.name;
  $("carga-detalle").textContent = "Haz clic o arrastra otro archivo para cambiar de factura";
  try {
    factura = leerFactura(decodificar(await archivo.arrayBuffer()));
    mostrarFactura();
  } catch (e) {
    factura = null;
    mostrarMensaje("error", `No se pudo leer la factura. ${e.message}`);
  }
}

// ---------- Excel ----------
function descargarPreciosExcel() {
  const dinero = (titulo, dato) => ({ titulo, tipo: "pesos", dato });
  descargarExcel(`precios-${factura.folio || "factura"}`, [{
    nombre: "Precios de venta",
    datos: filasPrecios,
    columnas: [
      { titulo: "Clave", ancho: 12, dato: (f) => f.concepto.clave },
      { titulo: "Producto", ancho: 46, dato: (f) => f.concepto.descripcion },
      { titulo: "Se vende por", dato: (f) => f.venta },
      { titulo: "Merma", ancho: 10, tipo: "porcentaje", dato: (f) => f.merma || null },
      dinero("Maquila por kilo", (f) => f.concepto.maquila?.valorUnitario),
      dinero("Costo Unitario", (f) => f.costoUnitario),
      ...(mostrarIeps() ? [dinero("IEPS", (f) => f.ieps)] : []),
      dinero("IVA", (f) => f.iva),
      dinero("Costo Total", (f) => f.costoTotal),
      ...UTILIDADES.map((u, i) => dinero(`Utilidad ${Math.round(u * 100)}%`, (f) => f.precios[i])),
    ],
  }]);
}

// ---------- PDF ----------
function descargarPdf() {
  const doc = new jspdf.jsPDF({ unit: "mm", format: "letter" });
  const ancho = doc.internal.pageSize.getWidth();
  const alto = doc.internal.pageSize.getHeight();
  const tinta = [55, 63, 71];
  const columnas = columnasPrecios();
  const anchoImporte = mostrarIeps() ? 16.5 : 17.5; // con IEPS hay una columna mas

  doc.addImage(LOGO_PNG, "PNG", 12, 10, 13, 18);
  doc.setTextColor(...tinta);
  doc.setFont("helvetica", "bold").setFontSize(15).text("Precios de venta", 30, 18);
  doc.setFont("helvetica", "normal").setFontSize(9).text(referencia(), 30, 24);

  doc.autoTable({
    startY: 33,
    margin: { top: 12, right: 12, bottom: 14, left: 12 },
    head: [columnas],
    body: filasPrecios.map((f) =>
      [f.concepto.descripcion, f.venta, ...[f.costoUnitario, ...(mostrarIeps() ? [f.ieps] : []), f.iva, f.costoTotal, ...f.precios].map(pesos)]),
    theme: "striped",
    rowPageBreak: "avoid",
    styles: { font: "helvetica", fontSize: 8, cellPadding: 1.4, textColor: tinta, valign: "middle" },
    headStyles: { fillColor: tinta, textColor: 255, fontSize: 7.5, halign: "center", valign: "middle" },
    alternateRowStyles: { fillColor: [232, 236, 239] },
    columnStyles: Object.fromEntries(
      columnas.map((_, i) => [i, i > 1 ? { halign: "right", cellWidth: anchoImporte } : { halign: "left", cellWidth: i ? 19 : "auto" }])),
  });

  const paginas = doc.getNumberOfPages();
  doc.setFontSize(8);
  for (let i = 1; i <= paginas; i++) {
    doc.setPage(i);
    doc.text(`Página ${i} de ${paginas}`, ancho - 12, alto - 7, { align: "right" });
  }
  const folio = factura.folio.replace(/[^\w-]/g, "_");
  doc.save(`precios-${folio || "factura"}.pdf`);
}

// ---------- Eventos ----------
$("archivo").addEventListener("change", (e) => {
  const [archivo] = e.target.files;
  if (archivo) cargarArchivo(archivo);
  e.target.value = ""; // permite volver a elegir el mismo archivo
});

const zona = $("zona-carga");
// Soltar el archivo fuera del recuadro no debe sacar al usuario de la pagina.
for (const evento of ["dragover", "drop"]) {
  window.addEventListener(evento, (e) => e.preventDefault());
}
zona.addEventListener("dragover", () => zona.classList.add("arrastrando"));
zona.addEventListener("dragleave", () => zona.classList.remove("arrastrando"));
zona.addEventListener("drop", (e) => {
  zona.classList.remove("arrastrando");
  const [archivo] = e.dataTransfer.files;
  if (archivo) cargarArchivo(archivo);
});

$("calcular").addEventListener("click", mostrarPrecios);
for (const id of ["factura-buscar", "factura-unidad", "factura-iva"]) $(id).addEventListener("input", filtrarFactura);
for (const id of ["precios-buscar", "precios-venta", "precios-iva"]) $(id).addEventListener("input", filtrarPrecios);
$("opcion-redondear").addEventListener("change", (e) => cambiarOpcion("redondear", e.target.checked));
$("opcion-ieps").addEventListener("change", (e) => cambiarOpcion("ieps", e.target.checked));
$("ver-revisar").addEventListener("click", () => {
  $("precios-buscar").value = $("precios-iva").value = "";
  $("precios-venta").value = "revisar";
  filtrarPrecios();
});
$("dialogo-form").addEventListener("input", actualizarDialogo);
$("dialogo-form").addEventListener("submit", guardarDialogo);
$("dialogo-cancelar").addEventListener("click", () => $("dialogo").close());
$("imprimir").addEventListener("click", () => window.print());
$("descargar").addEventListener("click", descargarPdf);
$("precios-excel").addEventListener("click", descargarPreciosExcel);
$("factura-excel").addEventListener("click", () =>
  descargarExcel(`factura-${factura.folio || "sin-folio"}`, hojasDeFacturas([factura])));
