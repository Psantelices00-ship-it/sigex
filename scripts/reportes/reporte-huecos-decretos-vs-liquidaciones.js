#!/usr/bin/env node
/**
 * Reporte: meses con liquidación de sueldos SIN decreto/resolución que cubra ese mes.
 * Nómina: hoja "Vigentes marzo 2026" del Excel CGR.
 * Ventana: 2019-01 → 2026-03.
 *
 * Uso:
 *   node scripts/reportes/reporte-huecos-decretos-vs-liquidaciones.js \
 *     --excel "/ruta/TITULARIDAD....xlsx" \
 *     --out "/Users/pablosantelices/Downloads/reporte_huecos_decretos_titularidad.xlsx"
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') })
const fs = require('fs')
const path = require('path')
const { Client } = require('pg')

let XLSX
try {
  XLSX = require('xlsx')
} catch {
  console.error('Falta dependencia xlsx. Instalá con: npm install xlsx')
  process.exit(1)
}

const FROM = { anio: 2019, mes: 1 }
const TO = { anio: 2026, mes: 3 }

function arg(name, def = null) {
  const i = process.argv.indexOf(name)
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1]
  return def
}

function normalizeRut(raw) {
  const s = String(raw || '')
    .toUpperCase()
    .replace(/\./g, '')
    .replace(/\s+/g, '')
    .trim()
  const m = s.match(/^(\d{6,8})-?([0-9K])$/)
  if (!m) return null
  return `${m[1]}-${m[2]}`
}

function ymKey(anio, mes) {
  return `${anio}-${String(mes).padStart(2, '0')}`
}

function monthsInRange(from, to) {
  const out = []
  let y = from.anio
  let m = from.mes
  while (y < to.anio || (y === to.anio && m <= to.mes)) {
    out.push({ anio: y, mes: m, key: ymKey(y, m) })
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out
}

function parseExcelDate(v) {
  if (v == null || v === '') return null
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.toISOString().slice(0, 10)
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Excel serial
    const epoch = Date.UTC(1899, 11, 30)
    const d = new Date(epoch + Math.round(v) * 86400000)
    return d.toISOString().slice(0, 10)
  }
  const s = String(v).trim()
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return `${m[1]}-${m[2]}-${m[3]}`
  m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return null
}

function monthStart(anio, mes) {
  return `${anio}-${String(mes).padStart(2, '0')}-01`
}

function monthEnd(anio, mes) {
  const d = new Date(Date.UTC(anio, mes, 0))
  return d.toISOString().slice(0, 10)
}

function coversMonth(decreto, anio, mes) {
  const ini = decreto.fecha_inicio
  if (!ini) return false
  const mIni = monthStart(anio, mes)
  const mFin = monthEnd(anio, mes)
  let fin = decreto.fecha_termino
  if (!fin && decreto.fecha_termino_texto) {
    // Término textual (p.ej. licencia): asumir cobertura abierta hasta TO
    fin = monthEnd(TO.anio, TO.mes)
  }
  if (!fin) {
    // Sin término: cubrir solo el mes de inicio (conservador) → mejor cubrir hasta TO
    fin = monthEnd(TO.anio, TO.mes)
  }
  return ini <= mFin && fin >= mIni
}

function sheetNameSafe(nombre, rut, used) {
  let base = String(nombre || rut || 'func')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .slice(0, 22)
  if (!base) base = String(rut || 'func').slice(0, 22)
  let name = base
  let i = 1
  while (used.has(name.toLowerCase())) {
    const suf = `_${i++}`
    name = (base.slice(0, 31 - suf.length) + suf).slice(0, 31)
  }
  used.add(name.toLowerCase())
  return name.slice(0, 31)
}

function readNomina(excelPath) {
  const wb = XLSX.readFile(excelPath, { cellDates: true })
  const sheetName =
    wb.SheetNames.find((n) => /vigentes?\s*marzo/i.test(n)) ||
    wb.SheetNames.find((n) => /marzo\s*2026/i.test(n)) ||
    wb.SheetNames[0]
  const ws = wb.Sheets[sheetName]
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true })
  let headerIdx = -1
  for (let i = 0; i < Math.min(15, rows.length); i++) {
    const r = rows[i] || []
    const joined = r.map((x) => String(x || '').toLowerCase()).join('|')
    if (joined.includes('rut') && (joined.includes('nombre') || joined.includes('estamento'))) {
      headerIdx = i
      break
    }
  }
  if (headerIdx < 0) throw new Error(`No encontré encabezados en hoja ${sheetName}`)
  const headers = (rows[headerIdx] || []).map((h) => String(h || '').trim())
  const idx = (re) => headers.findIndex((h) => re.test(h))
  const iNombre = idx(/^nombre/i)
  const iRut = idx(/^rut$/i)
  const iEstab = idx(/establecimiento/i)
  const iEstado = idx(/estado.*marzo|estado_marzo/i)
  const iContrato = idx(/tipo_de_contrato_03|tipo_de_contrato/i)
  const iIngreso = idx(/fechaing_03|fecha ingreso/i)

  const out = []
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i] || []
    const rut = normalizeRut(r[iRut])
    if (!rut) continue
    out.push({
      nombre: String(r[iNombre] || '').trim(),
      rut,
      establecimiento: iEstab >= 0 ? String(r[iEstab] || '').trim() : '',
      estado: iEstado >= 0 ? String(r[iEstado] || '').trim() : '',
      tipo_contrato: iContrato >= 0 ? String(r[iContrato] || '').trim() : '',
      fecha_ingreso: iIngreso >= 0 ? parseExcelDate(r[iIngreso]) : null,
    })
  }
  return { sheetName, funcionarios: out }
}

async function main() {
  const excelPath =
    arg('--excel') ||
    path.join(__dirname, '..', '..', 'tmp', 'reportes', 'TITULARIDAD_REVISION_LEY_CGR_FINAL.xlsx')
  const outPath =
    arg('--out') ||
    path.join(
      process.env.HOME || '.',
      'Downloads',
      `reporte_huecos_decretos_vs_liquidaciones_${new Date().toISOString().slice(0, 10)}.xlsx`
    )

  if (!fs.existsSync(excelPath)) {
    console.error('No existe Excel:', excelPath)
    process.exit(1)
  }
  if (!process.env.DATABASE_URL) {
    console.error('Falta DATABASE_URL en .env')
    process.exit(1)
  }

  console.log('Leyendo nómina:', excelPath)
  const { sheetName, funcionarios } = readNomina(excelPath)
  console.log(`Hoja "${sheetName}": ${funcionarios.length} funcionarios`)

  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
  })
  await client.connect()

  const ruts = funcionarios.map((f) => f.rut)
  const rutNums = ruts.map((r) => r.split('-')[0])

  // Map rut -> funcionario_id / nombre SIGEX
  const funcQ = await client.query(
    `SELECT id, rut_normalizado, nombre_completo
     FROM personal_funcionarios
     WHERE rut_normalizado = ANY($1::text[])
        OR rut_numero = ANY($2::text[])`,
    [ruts, rutNums]
  )
  const byRut = new Map()
  for (const row of funcQ.rows) {
    const rn = normalizeRut(row.rut_normalizado) || row.rut_normalizado
    byRut.set(rn, row)
    byRut.set(String(row.rut_normalizado || '').replace(/\./g, ''), row)
  }

  const ids = [...new Set(funcQ.rows.map((r) => r.id))]
  console.log(`En SIGEX: ${ids.length}/${funcionarios.length} funcionarios`)

  // Liquidaciones 2019-01 .. 2026-03
  const liqQ = await client.query(
    `SELECT COALESCE(NULLIF(lr.rut_normalizado, ''), f.rut_normalizado) AS rut,
            p.anio, p.mes, lr.establecimiento, lr.cargo
     FROM personal_liquidaciones_registros lr
     JOIN personal_liquidaciones_periodos p ON p.id = lr.periodo_id
     LEFT JOIN personal_funcionarios f ON f.id = lr.funcionario_id
     WHERE p.estado = 'completo'
       AND (p.anio > $1 OR (p.anio = $1 AND p.mes >= $2))
       AND (p.anio < $3 OR (p.anio = $3 AND p.mes <= $4))
       AND (
         (cardinality($5::uuid[]) > 0 AND lr.funcionario_id = ANY($5::uuid[]))
         OR lr.rut_normalizado = ANY($6::text[])
         OR f.rut_normalizado = ANY($6::text[])
         OR f.rut_numero = ANY($7::text[])
       )`,
    [
      FROM.anio,
      FROM.mes,
      TO.anio,
      TO.mes,
      ids,
      ruts,
      rutNums,
    ]
  )

  const liqByRut = new Map() // rut -> Map(ym -> info)
  for (const row of liqQ.rows) {
    const rut = normalizeRut(row.rut) || String(row.rut || '').trim()
    if (!rut) continue
    if (!liqByRut.has(rut)) liqByRut.set(rut, new Map())
    liqByRut.get(rut).set(ymKey(row.anio, row.mes), {
      anio: row.anio,
      mes: row.mes,
      establecimiento: row.establecimiento || null,
      cargo: row.cargo || null,
    })
  }

  // Decretos / resoluciones con extracción
  const decQ = await client.query(
    `SELECT d.id, d.funcionario_id, d.nombre_archivo, d.tipo_documental,
            d.extraccion_json,
            f.rut_normalizado
     FROM personal_documentos d
     JOIN personal_funcionarios f ON f.id = d.funcionario_id
     WHERE d.es_activo = TRUE
       AND d.funcionario_id = ANY($1::uuid[])
       AND (
         d.tipo_documental IN ('resolucion_nombramiento', 'consolidado_antiguo', 'contrato')
         OR d.nombre_archivo ILIKE '%DECRETO%'
         OR d.nombre_archivo ILIKE '%RESOLUC%'
         OR d.nombre_archivo ILIKE '%REX%'
         OR d.nombre_archivo ILIKE '%NOMBRAMIENTO%'
       )`,
    [ids.length ? ids : ['00000000-0000-0000-0000-000000000000']]
  )

  const decByRut = new Map()
  for (const row of decQ.rows) {
    const rut = normalizeRut(row.rut_normalizado) || row.rut_normalizado
    const x = row.extraccion_json && typeof row.extraccion_json === 'object' ? row.extraccion_json : {}
    const item = {
      doc_id: row.id,
      archivo: row.nombre_archivo,
      tipo: row.tipo_documental,
      n_decreto: x.n_decreto || null,
      fecha_decreto: x.fecha_decreto || null,
      fecha_inicio: x.fecha_inicio || null,
      fecha_termino: x.fecha_termino || null,
      fecha_termino_texto: x.fecha_termino_texto || null,
      horas: x.horas != null ? Number(x.horas) : null,
      establecimiento: x.establecimiento || null,
      manual: !!x.manual,
      fidedigno: !!(
        x.manual ||
        (x.n_decreto && x.fecha_inicio && (x.fecha_termino || x.fecha_termino_texto) && x.horas != null)
      ),
    }
    if (!decByRut.has(rut)) decByRut.set(rut, [])
    decByRut.get(rut).push(item)
  }

  await client.end()

  const allMonths = monthsInRange(FROM, TO)
  const resumen = []
  const huecos = []
  const individuales = [] // { meta, gaps, decretos, liquidaciones }

  for (const f of funcionarios) {
    const sigex = byRut.get(f.rut)
    const liqs = liqByRut.get(f.rut) || new Map()
    // also try without formatting variants
    const decs = decByRut.get(f.rut) || []

    const gaps = []
    for (const m of allMonths) {
      if (!liqs.has(m.key)) continue
      const covered = decs.some((d) => coversMonth(d, m.anio, m.mes))
      if (!covered) {
        const liq = liqs.get(m.key)
        const gap = {
          periodo: m.key,
          anio: m.anio,
          mes: m.mes,
          liq_establecimiento: liq.establecimiento,
          liq_cargo: liq.cargo,
        }
        gaps.push(gap)
        huecos.push({
          rut: f.rut,
          nombre: f.nombre,
          establecimiento: f.establecimiento,
          en_sigex: sigex ? 'SI' : 'NO',
          ...gap,
        })
      }
    }

    resumen.push({
      rut: f.rut,
      nombre: f.nombre,
      establecimiento: f.establecimiento,
      estado_marzo: f.estado,
      tipo_contrato: f.tipo_contrato,
      en_sigex: sigex ? 'SI' : 'NO',
      meses_con_liquidacion: liqs.size,
      decretos_cargados: decs.length,
      decretos_con_inicio: decs.filter((d) => d.fecha_inicio).length,
      meses_sin_decreto: gaps.length,
      periodos_sin_decreto: gaps.map((g) => g.periodo).join(', '),
    })

    individuales.push({
      f,
      sigex,
      gaps,
      decretos: decs,
      liquidaciones: [...liqs.values()].sort((a, b) => ymKey(a.anio, a.mes).localeCompare(ymKey(b.anio, b.mes))),
    })
  }

  // Build workbook
  const outWb = XLSX.utils.book_new()

  const resumenSheet = XLSX.utils.json_to_sheet(
    resumen.sort((a, b) => b.meses_sin_decreto - a.meses_sin_decreto || a.nombre.localeCompare(b.nombre))
  )
  XLSX.utils.book_append_sheet(outWb, resumenSheet, 'Resumen')

  const huecosSheet = XLSX.utils.json_to_sheet(
    huecos.sort((a, b) => a.nombre.localeCompare(b.nombre) || a.periodo.localeCompare(b.periodo))
  )
  XLSX.utils.book_append_sheet(outWb, huecosSheet, 'Huecos_detalle')

  // Individual sheets: only those with gaps (otherwise workbook huge)
  const usedNames = new Set(['resumen', 'huecos_detalle', 'leyenda'])
  const withGaps = individuales.filter((x) => x.gaps.length > 0)
  console.log(`Con huecos: ${withGaps.length}/${funcionarios.length}`)

  for (const item of withGaps) {
    const name = sheetNameSafe(item.f.nombre, item.f.rut, usedNames)
    const meta = [
      ['RUT', item.f.rut],
      ['Nombre', item.f.nombre],
      ['Establecimiento (nómina)', item.f.establecimiento],
      ['Estado marzo 2026', item.f.estado],
      ['En SIGEX', item.sigex ? 'SI' : 'NO'],
      ['Ventana', `${FROM.anio}-${String(FROM.mes).padStart(2, '0')} a ${TO.anio}-${String(TO.mes).padStart(2, '0')}`],
      ['Meses con liquidación', item.liquidaciones.length],
      ['Decretos/resoluciones', item.decretos.length],
      ['Meses SIN decreto', item.gaps.length],
      [],
      ['PERIODOS CON LIQUIDACIÓN Y SIN DECRETO QUE LOS CUBRA'],
      ['periodo', 'establecimiento_liq', 'cargo_liq'],
      ...item.gaps.map((g) => [g.periodo, g.liq_establecimiento || '', g.liq_cargo || '']),
      [],
      ['DECRETOS / RESOLUCIONES EN CARPETA'],
      [
        'n_decreto',
        'fecha_decreto',
        'fecha_inicio',
        'fecha_termino',
        'termino_texto',
        'horas',
        'establecimiento',
        'manual',
        'archivo',
      ],
      ...item.decretos.map((d) => [
        d.n_decreto || '',
        d.fecha_decreto || '',
        d.fecha_inicio || '',
        d.fecha_termino || '',
        d.fecha_termino_texto || '',
        d.horas ?? '',
        d.establecimiento || '',
        d.manual ? 'SI' : 'NO',
        d.archivo || '',
      ]),
      [],
      ['MESES CON LIQUIDACIÓN (ventana)'],
      ['periodo', 'establecimiento', 'cargo'],
      ...item.liquidaciones.map((l) => [
        ymKey(l.anio, l.mes),
        l.establecimiento || '',
        l.cargo || '',
      ]),
    ]
    const ws = XLSX.utils.aoa_to_sheet(meta)
    XLSX.utils.book_append_sheet(outWb, ws, name)
  }

  const leyenda = XLSX.utils.aoa_to_sheet([
    ['Reporte huecos decretos vs liquidaciones — Titularidad'],
    ['Nómina', sheetName],
    ['Fuente liquidaciones', 'personal_liquidaciones_registros (periodos completo)'],
    ['Fuente decretos', 'personal_documentos.extraccion_json (decretos/resoluciones/contratos activos)'],
    ['Ventana', `${FROM.anio}-${String(FROM.mes).padStart(2, '0')} → ${TO.anio}-${String(TO.mes).padStart(2, '0')}`],
    [],
    ['Criterio de hueco'],
    [
      'Mes con liquidación de sueldos donde NINGÚN decreto/resolución tiene fecha_inicio ≤ fin de mes y (fecha_termino ≥ inicio de mes, o término textual / sin término → se asume abierto hasta mar-2026).',
    ],
    [
      'Si un decreto no tiene fecha_inicio extraída, no cubre ningún mes (hay que completar a mano en Titularidad).',
    ],
    [],
    ['Hojas'],
    ['Resumen', 'Un funcionario por fila; columnas de conteos y lista de periodos sin decreto'],
    ['Huecos_detalle', 'Una fila por mes-funcionario sin cobertura'],
    ['Hojas individuales', 'Solo funcionarios con al menos 1 hueco (detalle + decretos + liquidaciones)'],
    [],
    ['Generado', new Date().toISOString()],
  ])
  XLSX.utils.book_append_sheet(outWb, leyenda, 'Leyenda')

  XLSX.writeFile(outWb, outPath)
  console.log('OK →', outPath)
  console.log(
    JSON.stringify(
      {
        funcionarios: funcionarios.length,
        con_huecos: withGaps.length,
        huecos_filas: huecos.length,
        out: outPath,
      },
      null,
      2
    )
  )
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
