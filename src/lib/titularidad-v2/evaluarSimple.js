/**
 * Motor SIMPLE de titularidad (reinicio 2026-12-10).
 *
 * Fuentes de prueba:
 *  - Solo decretos / resoluciones / contratos con fecha_inicio y fecha_termino (día-mes-año).
 *  - Si no hay esos actos: liquidaciones o licencias médicas → REVISAR (falta regularización).
 *
 * Ley N° 21.803 art. 28 bis + art. 41 transitorio (proceso único al 31-07-2025):
 *  1) Estar a contrata
 *  2) Concurso: no exigible en proceso transitorio
 *  3) ≥ 4 años continuos O ≥ 4 años discontinuos en últimos 6 años,
 *     con contrataciones sucesivas y continuas en los últimos 2 años
 *
 * Ley N° 21.176: titularidad de horas de extensión (solo si ya es titular).
 */

const CORTE = '2025-07-31'
const INICIO_2A = '2023-08-01'
const INICIO_4A = '2021-08-01'
const INICIO_6A = '2019-08-01'
const DIAS_4A = 1461 // ~4 años con un bisiesto

function parseIso(s) {
  if (!s) return null
  const m = String(s).trim().slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00`)
  return Number.isNaN(d.getTime()) ? null : `${m[1]}-${m[2]}-${m[3]}`
}

function toDate(iso) {
  const s = parseIso(iso)
  return s ? new Date(`${s}T12:00:00`) : null
}

function addDays(iso, n) {
  const d = toDate(iso)
  if (!d) return null
  d.setDate(d.getDate() + n)
  return d.toISOString().slice(0, 10)
}

function diasInclusive(a, b) {
  const d0 = toDate(a)
  const d1 = toDate(b)
  if (!d0 || !d1 || d1 < d0) return 0
  return Math.round((d1 - d0) / 86400000) + 1
}

function etiquetaActo(p) {
  const n = p.n_decreto ? `N° ${p.n_decreto}` : 'sin N°'
  const tipo = p.tipo_label || p.fuente || 'acto'
  return `${tipo} ${n} (${p.inicio} → ${p.termino}${p.horas != null ? `, ${p.horas}h` : ''})`
}

/**
 * Une intervalos [inicio,termino] dentro de [desde,hasta] y detecta huecos día a día.
 */
function coberturaContinua(periodos, desde, hasta) {
  const win0 = parseIso(desde)
  const win1 = parseIso(hasta)
  if (!win0 || !win1) return { ok: false, dias: 0, huecos: ['Ventana inválida'], tramos: [] }

  const tramos = []
  for (const p of periodos || []) {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (!ini || !fin || fin < ini) continue
    const a = ini < win0 ? win0 : ini
    const b = fin > win1 ? win1 : fin
    if (b < a) continue
    tramos.push({ ...p, a, b, etiqueta: etiquetaActo(p) })
  }
  tramos.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b))

  if (!tramos.length) {
    return { ok: false, dias: 0, huecos: [`Sin decretos/resoluciones con fechas en ${win0} → ${win1}`], tramos: [] }
  }

  // Fusionar solapes
  const merged = []
  for (const t of tramos) {
    const last = merged[merged.length - 1]
    if (!last) {
      merged.push({ a: t.a, b: t.b, fuentes: [t.etiqueta] })
      continue
    }
    const nextOk = addDays(last.b, 1)
    if (t.a <= nextOk) {
      if (t.b > last.b) last.b = t.b
      last.fuentes.push(t.etiqueta)
    } else {
      merged.push({ a: t.a, b: t.b, fuentes: [t.etiqueta] })
    }
  }

  const huecos = []
  let dias = 0
  let cursor = null
  for (const m of merged) {
    if (!cursor) {
      if (m.a > win0) huecos.push(`${win0} → ${addDays(m.a, -1)}`)
    } else {
      const need = addDays(cursor, 1)
      if (m.a > need) huecos.push(`${need} → ${addDays(m.a, -1)}`)
    }
    dias += diasInclusive(m.a, m.b)
    cursor = m.b > (cursor || '') ? m.b : cursor
  }
  if (cursor && cursor < win1) {
    const need = addDays(cursor, 1)
    if (need && need <= win1) huecos.push(`${need} → ${win1}`)
  }

  return {
    ok: huecos.length === 0,
    dias,
    huecos,
    tramos: merged,
    fuentes: [...new Set(merged.flatMap((m) => m.fuentes))],
  }
}

/** Meses calendario con al menos un día cubierto por decreto (vía discontinua). */
function mesesCubiertos(periodos, desde, hasta) {
  const win0 = parseIso(desde)
  const win1 = parseIso(hasta)
  const set = new Set()
  for (const p of periodos || []) {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (!ini || !fin || fin < ini) continue
    let cur = ini < win0 ? win0 : ini
    const end = fin > win1 ? win1 : fin
    if (end < cur) continue
    let y = Number(cur.slice(0, 4))
    let m = Number(cur.slice(5, 7))
    const y1 = Number(end.slice(0, 4))
    const m1 = Number(end.slice(5, 7))
    while (y < y1 || (y === y1 && m <= m1)) {
      set.add(`${y}-${String(m).padStart(2, '0')}`)
      m += 1
      if (m > 12) {
        m = 1
        y += 1
      }
    }
  }
  return { meses: set.size, lista: [...set].sort() }
}

function cubreFecha(periodos, fecha) {
  const f = parseIso(fecha)
  if (!f) return null
  for (const p of periodos || []) {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (ini && fin && ini <= f && f <= fin) return p
  }
  return null
}

/**
 * @param {object} input
 * @param {object[]} input.periodos - actos con inicio/termino completos
 * @param {object[]} input.periodosAbiertos - actos sin término (solo alerta)
 * @param {string[]} input.liquidacionesYm - 'YYYY-MM'
 * @param {number} input.licenciasCount
 * @param {string|null} input.tipoContrato
 * @param {number|null} input.horasPlanilla
 * @param {string|null} input.nombre
 * @param {string|null} input.rut
 */
/**
 * Actos sin término (o con N° OCR dudoso pero con fechas) se asumen vigentes
 * hasta el corte si su inicio es ≤ corte. Así las resoluciones/decretos abiertos
 * y ratificaciones sin fecha de término explícita sí cuentan.
 */
function periodosEfectivos(periodosIn, abiertosIn) {
  const cerrados = (periodosIn || []).filter((p) => parseIso(p.inicio) && parseIso(p.termino))
  const asumidos = []
  for (const p of abiertosIn || []) {
    const ini = parseIso(p.inicio)
    if (!ini || ini > CORTE) continue
    // Si ya trae término, úsalo; si no, asume vigente al corte
    const fin = parseIso(p.termino) || CORTE
    if (fin < ini) continue
    asumidos.push({
      ...p,
      inicio: ini,
      termino: fin,
      termino_asumido: !parseIso(p.termino),
      tipo_label: p.termino_asumido || !parseIso(p.termino)
        ? `${p.tipo_label || 'Decreto/Resolución'} (vigente al corte; sin término en PDF)`
        : p.tipo_label || 'Decreto/Resolución',
    })
  }
  // También: cerrados con solo inicio en abiertos mal clasificados
  for (const p of periodosIn || []) {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (ini && !fin && ini <= CORTE) {
      asumidos.push({
        ...p,
        inicio: ini,
        termino: CORTE,
        termino_asumido: true,
        tipo_label: `${p.tipo_label || 'Decreto/Resolución'} (vigente al corte; sin término en PDF)`,
      })
    }
  }
  return [...cerrados, ...asumidos]
}

function evaluarSimple(input) {
  const abiertos = input.periodosAbiertos || []
  const periodos = periodosEfectivos(input.periodos || [], abiertos)
  const liqs = input.liquidacionesYm || []
  const licencias = Number(input.licenciasCount || 0)
  const tipo = String(input.tipoContrato || '').toUpperCase()
  const esReemplazoPlanilla = /REEMPLAZ/.test(tipo)
  // Si hay decretos/resoluciones de contratación, prevalecen sobre la etiqueta de planilla
  const tieneActosContrata = periodos.length > 0

  const actoCorte = cubreFecha(periodos, CORTE)
  const cont4 = coberturaContinua(periodos, INICIO_4A, CORTE)
  const cont2 = coberturaContinua(periodos, INICIO_2A, CORTE)
  const disc6 = mesesCubiertos(periodos, INICIO_6A, CORTE)
  const viaContinua = cont4.ok && cont4.dias >= DIAS_4A && cont2.ok
  const viaDiscontinua = !viaContinua && disc6.meses >= 48 && cont2.ok

  const fuentesUsadas = [...new Set([...(cont4.fuentes || []), ...(cont2.fuentes || [])])]
  if (actoCorte) fuentesUsadas.push(etiquetaActo(actoCorte))

  let resultado = 'NO_TITULAR'
  let ley = null
  let via = null
  let porque = ''
  let fuentes = ''

  // Sin actos con fechas (ni abiertos asumibles)
  if (!periodos.length) {
    if (liqs.length > 0 || licencias > 0) {
      resultado = 'REVISAR'
      ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
      porque =
        `No hay decretos/resoluciones de contratación con fechas. ` +
        `Hay ${liqs.length} mes(es) con liquidación` +
        (licencias ? ` y ${licencias} licencia(s) médica(s)` : '') +
        `. Revisar: falta resolución de ratificación / decreto correspondiente.`
      fuentes = [
        liqs.length ? `Liquidaciones: ${liqs.slice(0, 6).join(', ')}${liqs.length > 6 ? '…' : ''}` : null,
        licencias ? `Licencias médicas: ${licencias}` : null,
      ]
        .filter(Boolean)
        .join(' | ')
    } else {
      resultado = 'NO_TITULAR'
      ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
      porque =
        'Sin decretos/resoluciones con fechas de contrato y sin liquidaciones ni licencias que permitan revisión.'
      fuentes = 'Sin antecedentes en SIGEX'
    }
    return pack(input, {
      resultado,
      ley,
      via,
      porque,
      fuentes,
      cont4,
      cont2,
      disc6,
      actoCorte,
      abiertos,
      periodos,
    })
  }

  // Reemplazo solo bloquea si NO hay actos de contratación que acrediten el vínculo
  if (esReemplazoPlanilla && !tieneActosContrata) {
    resultado = 'REVISAR'
    ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
    porque =
      'Planilla indica reemplazo y no hay decretos/resoluciones de contratación con fechas. Revisar si corresponde contrata.'
    fuentes = 'Planilla'
    return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
  }

  if (!actoCorte) {
    if (liqs.length || licencias) {
      resultado = 'REVISAR'
      ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
      porque = `Ningún decreto/resolución cubre el corte ${CORTE}. Hay liquidaciones/licencias: revisar si falta resolución de ratificación.`
      fuentes = `Decretos revisados: ${(periodos || []).slice(0, 5).map(etiquetaActo).join('; ')}`
    } else {
      resultado = 'NO_TITULAR'
      ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
      porque = `No hay decreto/resolución vigente al corte ${CORTE} (art. 41 transitorio).`
      fuentes = (periodos || []).slice(0, 8).map(etiquetaActo).join(' ; ')
    }
    return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
  }

  if (!cont2.ok) {
    resultado = 'NO_TITULAR'
    ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
    porque = `No tiene contrataciones sucesivas y continuas en los últimos 2 años (${INICIO_2A} → ${CORTE}). Huecos: ${cont2.huecos
      .slice(0, 4)
      .join('; ')}`
    fuentes = (cont2.fuentes || []).join(' ; ') || (periodos || []).slice(0, 8).map(etiquetaActo).join(' ; ')
    return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
  }

  const notaReemplazo = esReemplazoPlanilla
    ? ' Nota: planilla dice reemplazo, pero hay decretos/resoluciones de contratación que se usaron para el cómputo.'
    : ''
  const notaAsumidos = periodos.some((p) => p.termino_asumido)
    ? ' Algunos actos no traían fecha de término en el PDF: se tomaron vigentes al 31-07-2025.'
    : ''

  if (viaContinua) {
    resultado = 'TITULAR'
    ley = 'Ley N° 21.803 art. 28 bis (art. 41 transitorio)'
    via = 'continua_4_anios'
    porque =
      `Cumple 4 años continuos a contrata (${INICIO_4A} → ${CORTE}, ${cont4.dias} días) y últimos 2 años continuos. Corte cubierto por ${etiquetaActo(actoCorte)}.` +
      notaAsumidos +
      notaReemplazo
    fuentes = [...new Set([...(cont4.fuentes || []), etiquetaActo(actoCorte)])].join(' ; ')
    return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
  }

  if (viaDiscontinua) {
    resultado = 'TITULAR'
    ley = 'Ley N° 21.803 art. 28 bis (art. 41 transitorio)'
    via = 'discontinua_6_anios'
    porque =
      `Cumple vía discontinua: ${disc6.meses} meses con decreto/resolución en últimos 6 años (${INICIO_6A} → ${CORTE}) y últimos 2 años continuos. Corte: ${etiquetaActo(actoCorte)}.` +
      notaAsumidos +
      notaReemplazo
    fuentes = [...new Set([...(cont2.fuentes || []), etiquetaActo(actoCorte)])].join(' ; ')
    return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
  }

  resultado = 'NO_TITULAR'
  ley = 'Ley N° 21.803 (art. 28 bis / 41 trans.)'
  porque = `No alcanza antigüedad: vía continua ${cont4.dias} días (mín. ${DIAS_4A}) con huecos ${cont4.huecos
    .slice(0, 3)
    .join('; ') || 'n/d'}; vía discontinua ${disc6.meses}/48 meses en 6 años.`
  fuentes = (periodos || []).slice(0, 10).map(etiquetaActo).join(' ; ')
  return pack(input, { resultado, ley, via, porque, fuentes, cont4, cont2, disc6, actoCorte, abiertos, periodos })
}

function pack(input, r) {
  return {
    nombre: input.nombre || null,
    rut: input.rut || null,
    resultado: r.resultado,
    ley: r.ley,
    via: r.via,
    porque: r.porque,
    fuentes: r.fuentes,
    horas_planilla: input.horasPlanilla ?? null,
    horas_acto_corte: r.actoCorte?.horas ?? null,
    establecimiento: input.establecimiento || null,
    tipo_contrato: input.tipoContrato || null,
    n_decretos_con_fechas: (r.periodos || []).length,
    n_actos_abiertos: (r.abiertos || []).length,
    n_liquidaciones: (input.liquidacionesYm || []).length,
    n_licencias: Number(input.licenciasCount || 0),
    dias_continuos_4a: r.cont4?.dias ?? 0,
    huecos_4a: (r.cont4?.huecos || []).join(' | '),
    huecos_2a: (r.cont2?.huecos || []).join(' | '),
    meses_6a: r.disc6?.meses ?? 0,
    acto_corte: r.actoCorte ? etiquetaActo(r.actoCorte) : '',
    corte: CORTE,
    decision_manual: input.decisionManual || null,
    decision_nota: input.decisionNota || null,
  }
}

module.exports = {
  evaluarSimple,
  coberturaContinua,
  mesesCubiertos,
  parseIso,
  CORTE,
  INICIO_2A,
  INICIO_4A,
  INICIO_6A,
  DIAS_4A,
}
