/**
 * Carga solo decretos / resoluciones / contratos con fechas para titularidad-v2.
 */
const db = require('../../db')
const { formatearRut } = require('../rutChileno')
const { parseIso } = require('./evaluarSimple')

function tipoLabel(tipo, nombre) {
  const t = String(tipo || '')
  const u = String(nombre || '').toUpperCase()
  if (t === 'resolucion_nombramiento' || /RESOLUC/.test(u)) return 'Resolución'
  if (t === 'contrato' || /CONTRATO/.test(u)) return 'Contrato'
  if (t === 'regularizacion_titularidad' || /REGULARIZ|RATIFIC/.test(u)) return 'Regularización'
  return 'Decreto'
}

function nDecretoIlegible(n) {
  if (n == null || String(n).trim() === '') return false
  const s = String(n).trim().replace(/^N\.?\s*°?\s*/i, '')
  // OCR basura típica: N° 1–9
  return /^\d{1,2}$/.test(s) && Number(s) <= 9
}

function periodoDesdeDoc(doc) {
  const x = doc.extraccion_json && typeof doc.extraccion_json === 'object' ? doc.extraccion_json : null
  if (!x) return null
  const inicio = parseIso(x.fecha_inicio || x.fecha_decreto)
  let termino = parseIso(x.fecha_termino)
  if (!termino && x.fecha_termino_texto && /indefin|sin t[eé]rmino|vigente/i.test(String(x.fecha_termino_texto))) {
    termino = null
  }
  if (!inicio) return null

  const blob = `${doc.tipo_documental || ''} ${doc.nombre_archivo || ''} ${x.tipo_acto || ''}`.toUpperCase()
  if (/TITULAR/.test(blob) && !/CONTRATA|DESIGNACI|NOMBRAM|REGULARIZ|RATIFIC/.test(blob)) {
    // horas ya titular: no cuentan para antigüedad a contrata
    return null
  }
  const nDec = x.n_decreto != null && x.n_decreto !== '' ? String(x.n_decreto) : null
  const ilegible = nDecretoIlegible(nDec)
  if (/REEMPLAZ/.test(blob)) {
    // reemplazo: no suma antigüedad automática
    return {
      inicio,
      termino,
      horas: x.horas != null && x.horas !== '' ? Number(x.horas) : null,
      n_decreto: nDec,
      fuente: doc.tipo_documental || 'decreto',
      tipo_label: tipoLabel(doc.tipo_documental, doc.nombre_archivo),
      nombre_archivo: doc.nombre_archivo || null,
      doc_id: doc.id,
      es_reemplazo: true,
      n_ilegible: ilegible,
    }
  }

  return {
    inicio,
    termino,
    horas: x.horas != null && x.horas !== '' ? Number(x.horas) : null,
    n_decreto: nDec,
    fuente: doc.tipo_documental || 'decreto',
    tipo_label: tipoLabel(doc.tipo_documental, doc.nombre_archivo),
    nombre_archivo: doc.nombre_archivo || null,
    doc_id: doc.id,
    es_reemplazo: false,
    // N° OCR dudoso: no prueba automática → se trata como abierto a revisar
    forzar_revisar: ilegible,
  }
}

function dedupePeriodos(list) {
  const seen = new Set()
  const out = []
  for (const p of list) {
    const k = `${p.inicio}|${p.termino || 'open'}|${p.n_decreto || ''}|${p.horas || ''}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push(p)
  }
  return out
}

async function ensureDecisionTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS personal_titularidad_decisiones (
      rut_normalizado TEXT PRIMARY KEY,
      decision TEXT NOT NULL CHECK (decision IN ('TITULAR','NO_TITULAR')),
      nota TEXT,
      usuario TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
}

async function cargarLotePorRuts(rutsNormalizados) {
  const ruts = [...new Set((rutsNormalizados || []).filter(Boolean))]
  if (!ruts.length) return new Map()

  await ensureDecisionTable().catch(() => {})

  const [funcs, docs, liqs, lics, decs] = await Promise.all([
    db.query(
      `SELECT id, rut_normalizado, nombre_completo, tipo_contrato, ubicacion, profesion
       FROM personal_funcionarios
       WHERE rut_normalizado = ANY($1::text[])`,
      [ruts]
    ),
    db.query(
      `SELECT d.funcionario_id, d.id, d.tipo_documental, d.nombre_archivo, d.extraccion_json
       FROM personal_documentos d
       JOIN personal_funcionarios f ON f.id = d.funcionario_id
       WHERE f.rut_normalizado = ANY($1::text[])
         AND d.es_activo = TRUE
         AND d.extraccion_json IS NOT NULL
         AND (
           d.tipo_documental IN (
             'resolucion_nombramiento','contrato','regularizacion_titularidad','decreto','consolidado_antiguo'
           )
           OR d.nombre_archivo ~* 'DECRETO|RESOLUC|NOMBRAMIENTO|CONTRATO|REGULARIZ|RATIFIC'
         )`,
      [ruts]
    ).catch(() => ({ rows: [] })),
    db.query(
      `SELECT COALESCE(lr.funcionario_id::text,'') AS funcionario_id, lr.rut_normalizado, p.mes, p.anio
       FROM personal_liquidaciones_registros lr
       JOIN personal_liquidaciones_periodos p ON p.id = lr.periodo_id
       WHERE p.estado = 'completo'
         AND (lr.rut_normalizado = ANY($1::text[]) OR lr.funcionario_id IN (
           SELECT id FROM personal_funcionarios WHERE rut_normalizado = ANY($1::text[])
         ))`,
      [ruts]
    ).catch(() => ({ rows: [] })),
    db.query(
      `SELECT f.rut_normalizado, count(*)::int AS n
       FROM personal_licencias l
       JOIN personal_funcionarios f ON f.id = l.funcionario_id
       WHERE f.rut_normalizado = ANY($1::text[])
       GROUP BY f.rut_normalizado`,
      [ruts]
    ).catch(() => ({ rows: [] })),
    db.query(
      `SELECT rut_normalizado, decision, nota, usuario, updated_at
       FROM personal_titularidad_decisiones
       WHERE rut_normalizado = ANY($1::text[])`,
      [ruts]
    ).catch(() => ({ rows: [] })),
  ])

  const byFunc = new Map()
  for (const f of funcs.rows) byFunc.set(String(f.id), f)

  const docsByFunc = new Map()
  for (const d of docs.rows) {
    const k = String(d.funcionario_id)
    if (!docsByFunc.has(k)) docsByFunc.set(k, [])
    docsByFunc.get(k).push(d)
  }

  const liqByRut = new Map()
  const liqByFunc = new Map()
  for (const r of liqs.rows) {
    const ym = `${r.anio}-${String(r.mes).padStart(2, '0')}`
    if (r.rut_normalizado) {
      if (!liqByRut.has(r.rut_normalizado)) liqByRut.set(r.rut_normalizado, new Set())
      liqByRut.get(r.rut_normalizado).add(ym)
    }
    if (r.funcionario_id) {
      if (!liqByFunc.has(r.funcionario_id)) liqByFunc.set(r.funcionario_id, new Set())
      liqByFunc.get(r.funcionario_id).add(ym)
    }
  }

  const licByRut = new Map(lics.rows.map((r) => [r.rut_normalizado, r.n]))
  const decByRut = new Map(decs.rows.map((r) => [r.rut_normalizado, r]))

  const out = new Map()
  for (const f of funcs.rows) {
    const raw = (docsByFunc.get(String(f.id)) || []).map(periodoDesdeDoc).filter(Boolean)
    const all = dedupePeriodos(raw)
    // Cerrados con fechas (aunque N° OCR sea dudoso: las fechas sí cuentan)
    const periodos = all.filter((p) => !p.es_reemplazo && p.termino && p.inicio)
    // Abiertos (sin término): el motor los asume vigentes al corte
    const periodosAbiertos = all.filter((p) => !p.es_reemplazo && p.inicio && !p.termino)
    const liqSet = new Set([
      ...(liqByFunc.get(String(f.id)) || []),
      ...(liqByRut.get(f.rut_normalizado) || []),
    ])
    const decision = decByRut.get(f.rut_normalizado)
    out.set(f.rut_normalizado, {
      nombre: f.nombre_completo,
      rut: formatearRut(f.rut_normalizado),
      rut_normalizado: f.rut_normalizado,
      tipoContrato: f.tipo_contrato,
      establecimiento: f.ubicacion,
      periodos,
      periodosAbiertos,
      liquidacionesYm: [...liqSet].sort(),
      licenciasCount: licByRut.get(f.rut_normalizado) || 0,
      decisionManual: decision?.decision || null,
      decisionNota: decision?.nota || null,
    })
  }
  return out
}

async function guardarDecision(rutNormalizado, decision, nota, usuario) {
  await ensureDecisionTable()
  const d = String(decision || '').toUpperCase()
  if (d !== 'TITULAR' && d !== 'NO_TITULAR') {
    throw new Error('decision debe ser TITULAR o NO_TITULAR')
  }
  await db.query(
    `INSERT INTO personal_titularidad_decisiones (rut_normalizado, decision, nota, usuario, updated_at)
     VALUES ($1,$2,$3,$4,NOW())
     ON CONFLICT (rut_normalizado) DO UPDATE
       SET decision = EXCLUDED.decision,
           nota = EXCLUDED.nota,
           usuario = EXCLUDED.usuario,
           updated_at = NOW()`,
    [rutNormalizado, d, nota || null, usuario || null]
  )
  return { rut_normalizado: rutNormalizado, decision: d, nota: nota || null }
}

module.exports = {
  cargarLotePorRuts,
  guardarDecision,
  ensureDecisionTable,
  periodoDesdeDoc,
  tipoLabel,
}
