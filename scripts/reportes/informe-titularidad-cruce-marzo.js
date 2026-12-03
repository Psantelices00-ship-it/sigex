#!/usr/bin/env node
/**
 * Cruce 187 nominados "Vigentes marzo 2026" × motor Ley 21.803 (art. 28 bis).
 * Uso:
 *   node scripts/reportes/informe-titularidad-cruce-marzo.js
 *   node scripts/reportes/informe-titularidad-cruce-marzo.js --out "/ruta/v4.xlsx"
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') })

const fs = require('fs')
const path = require('path')
const XLSX = require('xlsx')
const { normalizeRutParts, formatearRut } = require('../../src/lib/rutChileno')
const { evaluarTitularidad } = require('../../src/lib/titularidad/evaluar')
const { cargarLoteEvaluacion } = require('../../src/lib/titularidad/cargarLote')
const { parseIso, primerDiaHabilMarzo } = require('../../src/lib/titularidad/timeline')

const EXCEL =
  process.env.TITULARIDAD_EXCEL ||
  '/Users/pablosantelices/Downloads/TITULARIDAD REVISION LEY CGR FINAL.xlsx'
const OUT_DEFAULT =
  '/Users/pablosantelices/Downloads/INFORME_CRUCE_VIGENTES_MARZO_TITULARIDAD_21803_v4.xlsx'

function arg(flag) {
  const i = process.argv.indexOf(flag)
  if (i < 0) return null
  return process.argv[i + 1] || true
}

function dmyToIso(s) {
  if (!s) return null
  const m = String(s)
    .trim()
    .match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return parseIso(s)
}

function huecosExactos(ev) {
  return [...(ev.metricas?.continuidad24_huecos || []), ...(ev.metricas?.continuidad48_huecos || [])].join(
    ' | '
  )
}

function actosUsados(ev) {
  const horas = ev.metricas?.actosDetalle || ''
  const marzo = (ev.metricas?.actosVigenciaMarzo || [])
    .map((a) =>
      [a.n_decreto ? `N° ${a.n_decreto}` : null, a.inicio, a.termino_explicito ? a.termino : `${a.termino}(eff)`, a.fuente]
        .filter(Boolean)
        .join(' ')
    )
    .join(' | ')
  return { horas, marzo }
}

;(async () => {
  const OUT = arg('--out') || OUT_DEFAULT
  const wb = XLSX.readFile(EXCEL, { cellDates: true })
  const raw = XLSX.utils.sheet_to_json(wb.Sheets['Vigentes marzo 2026'], {
    defval: null,
    raw: false,
  })
  const nominados = raw
    .slice(1)
    .map((r) => {
      const nombre = String(r['Funcionarios de 07-2025 con contrato vigente en marzo de 2026'] || '').trim()
      const rutRaw = String(r.__EMPTY || '').trim()
      const parts = normalizeRutParts(rutRaw)
      return {
        nombre,
        rut: parts ? formatearRut(parts.rut_normalizado) : rutRaw,
        rut_normalizado: parts?.rut_normalizado || rutRaw.replace(/[.\-]/g, '').toUpperCase(),
        fecha_ingreso: dmyToIso(r.__EMPTY_1),
        fecha_termino: dmyToIso(r.__EMPTY_2),
        establecimiento: r.__EMPTY_4,
        jornada: r.__EMPTY_6 != null ? Number(String(r.__EMPTY_6).replace(/\D/g, '')) || null : null,
        profesion: r.__EMPTY_9,
        tipo_contrato: r.__EMPTY_10,
        fechaing_03: dmyToIso(r.__EMPTY_13),
        fechafin_03: dmyToIso(r.__EMPTY_14),
        jornada_03: r.__EMPTY_17 != null ? Number(String(r.__EMPTY_17).replace(/\D/g, '')) || null : null,
        tipo_03: r.__EMPTY_19,
        estado_marzo: r.__EMPTY_20,
      }
    })
    .filter((r) => r.nombre && r.rut_normalizado)

  const lote = await cargarLoteEvaluacion()
  const byRut = new Map()
  for (const d of lote) {
    const p = normalizeRutParts(d.rut)
    byRut.set(p?.rut_normalizado || String(d.rut || '').replace(/[.\-]/g, '').toUpperCase(), d)
  }

  const filas = []
  let cumple = 0
  let no = 0
  let revisar = 0
  let sinSigex = 0
  const habilMarzo = primerDiaHabilMarzo(2026)

  for (const n of nominados) {
    const enSigex = byRut.has(n.rut_normalizado)
    let data = byRut.get(n.rut_normalizado)
    if (!data) {
      sinSigex++
      data = {
        nombre: n.nombre,
        rut: n.rut,
        periodos: [],
        liquidacionesYm: [],
        cargo: n.profesion,
        establecimiento: n.establecimiento,
        sinAntecedentesSigex: true,
      }
    }

    const periodos = [...(data.periodos || [])]
    // Planilla julio: tipificación / jornada al corte (no inventa historial completo)
    if (n.fecha_ingreso) {
      periodos.push({
        inicio: n.fecha_ingreso,
        termino: n.fecha_termino || '2025-07-31',
        calidad: n.tipo_contrato || 'CONTRATA DOCENTE',
        horas: n.jornada,
        establecimiento: n.establecimiento,
        mismoSostenedor: true,
        fuente: 'excel_vigentes_marzo',
        fecha_decreto: n.fecha_ingreso,
      })
    }
    // Solo vigencia marzo 2026 (no horas al corte 2025)
    if (n.fechaing_03) {
      periodos.push({
        inicio: n.fechaing_03,
        termino: n.fechafin_03 || null,
        calidad: n.tipo_03 || n.tipo_contrato || 'CONTRATA',
        horas: null,
        establecimiento: n.establecimiento,
        mismoSostenedor: true,
        fuente: 'excel_marzo_2026',
        fecha_decreto: n.fechaing_03,
      })
    }

    const ev = evaluarTitularidad('21803', 'transitorio', '2025-07-31', {
      ...data,
      periodos,
      nombre: n.nombre,
      rut: n.rut,
      jornadaJulio: n.jornada,
      fechaVerificacionVigencia: habilMarzo,
      sinAntecedentesSigex: data.sinAntecedentesSigex === true || !enSigex,
    })

    if (ev.estado === 'CUMPLE') cumple++
    else if (ev.estado === 'REVISAR') revisar++
    else no++

    const actos = actosUsados(ev)
    const motivo =
      (ev.motivos || []).join(' | ') ||
      (ev.estado === 'CUMPLE'
        ? `Cumple vía ${ev.via || 'n/d'}. Horas contrata: ${ev.horas}; reemplazo: ${ev.horasReemplazo || 0}. Meses completos: ${ev.metricas?.mesesCompletosVentana}.`
        : '')

    filas.push({
      nombre: n.nombre,
      rut: n.rut,
      establecimiento_excel: n.establecimiento,
      tipo_contrato_jul2025: n.tipo_contrato,
      jornada_jul2025: n.jornada,
      fecha_ingreso_excel: n.fecha_ingreso,
      fecha_termino_excel: n.fecha_termino,
      fecha_inicio_marzo_2026: n.fechaing_03,
      fecha_termino_marzo_2026: n.fechafin_03,
      tipo_contrato_mar2026: n.tipo_03,
      jornada_mar2026: n.jornada_03,
      estado_marzo: n.estado_marzo,
      en_sigex: enSigex ? 'SI' : 'NO',
      resultado: ev.estado,
      via_aplicada: ev.via || '',
      meses_completos_ventana: ev.metricas?.mesesCompletosVentana ?? null,
      dias_sueltos_ventana: ev.metricas?.diasSueltosVentana ?? null,
      horas_contrata: ev.horas,
      horas_reemplazo: ev.horasReemplazo ?? ev.metricas?.horasReemplazoCorte ?? 0,
      actos_horas_corte: actos.horas,
      actos_vigencia_marzo: actos.marzo,
      cubre_ultimos_24: ev.metricas?.cubreUltimos24Meses ? 'SI' : 'NO',
      via_continua_ok: ev.metricas?.viaContinuaOk ? 'SI' : 'NO',
      vigente_2026_03_02: ev.metricas?.vigenteMarzoOk == null ? '' : ev.metricas.vigenteMarzoOk ? 'SI' : 'NO',
      huecos_exactos: huecosExactos(ev),
      causa: motivo,
      antecedente_faltante: ev.antecedenteFaltante || '',
      es_directivo: ev.esDirectivo ? 'SI' : 'NO',
      designaciones_sigex: (data.periodos || []).length,
      liquidaciones_meses: (data.liquidacionesYm || []).length,
    })
  }

  const resumen = [
    { metrica: 'Nominados', valor: nominados.length },
    { metrica: 'SIGEX', valor: nominados.length - sinSigex },
    { metrica: 'Sin SIGEX', valor: sinSigex },
    { metrica: 'CUMPLE', valor: cumple },
    { metrica: 'NO CUMPLE', valor: no },
    { metrica: 'REVISAR', valor: revisar },
    { metrica: 'Corte', valor: '2025-07-31' },
    { metrica: 'Vigencia marzo', valor: habilMarzo },
    {
      metrica: 'Criterios',
      valor:
        'v4 CGR 2026-12-03: secuencia art. 28 bis; marzo tardío ≠ rechazo; meses fecha-a-fecha; abiertos→REVISAR; reemplazo aparte; sin tope 44',
    },
    { metrica: 'Generado', valor: new Date().toISOString() },
  ]

  const outWb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(resumen), 'Resumen')
  XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(filas), 'Cruce evaluación')
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f.resultado === 'CUMPLE')),
    'Solo CUMPLE'
  )
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f.resultado === 'NO CUMPLE')),
    'NO CUMPLE'
  )
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f.resultado === 'REVISAR')),
    'REVISAR'
  )

  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  XLSX.writeFile(outWb, OUT)
  const tmp = path.join(__dirname, '..', '..', 'tmp', 'informe-cruce-vigentes-marzo-titularidad-v4.xlsx')
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  XLSX.writeFile(outWb, tmp)

  const pick = (re) => {
    const f = filas.find((x) => re.test(x.nombre))
    return f && {
      e: f.resultado,
      via: f.via_aplicada,
      h: f.horas_contrata,
      hr: f.horas_reemplazo,
      m: f.meses_completos_ventana,
      causa: String(f.causa || '').slice(0, 120),
    }
  }

  const listaDisc = [
    /ALARC[OÓ]N CONTRERAS/,
    /ALMEYDA OPAZO/,
    /ALVIAL ARANEDA/,
    /ARROYO SOTO/,
    /BRAVO VILLAR+OEL/,
    /CARRASCO LARA/,
    /CIFUENTES MATAMALA/,
    /CONTRERAS AEDO/,
    /ELGUETA CABEZAS/,
    /FIGUEROA ARACENA/,
    /FIGUEROA TASSO/,
    /FUENTEALBA MELGAREJO/,
    /LIRA CAAMA/,
    /L[OÓ]PEZ HERN/,
    /MU[NÑ]OZ SEP[UÚ]LVEDA/,
    /ORTIZ PALMA/,
    /PAREDES ACEITUNO/,
    /PARRA S/,
    /QUEZADA FUENTEALBA/,
    /RIQUELME LEIVA/,
    /SOTO ESCARE/,
    /ULLOA MART/,
    /VIDAL SANTIB/,
  ].map((re) => {
    const f = filas.find((x) => re.test(x.nombre))
    return f ? { n: f.nombre, e: f.resultado, via: f.via_aplicada, m: f.meses_completos_ventana } : null
  })

  const listaAbiertos = [
    /ABURTO CABRERA/,
    /BURGOS PINCHEIRA/,
    /CABRERA R[IÍ]OS/,
    /CARTES D[IÍ]AZ/,
    /CEA MALDONADO/,
    /CID ULLOA/,
    /CONCHA CONCHA/,
    /CRUCES GRAND/,
    /DELGADO S/,
    /INOSTROZA ELGUETA/,
    /MARDONES SAAVEDRA/,
    /P[EÉ]REZ ARIAS/,
    /S[AÁ]EZ FERN/,
    /SAN MART[IÍ]N VIDAL/,
    /S[AÁ]NCHEZ VALLEJO/,
    /VERGARA CALVO/,
    /ZAVALA ALTAMIRANO/,
  ].map((re) => {
    const f = filas.find((x) => re.test(x.nombre))
    return f ? { n: f.nombre, e: f.resultado, ant: f.antecedente_faltante } : null
  })

  console.log(
    JSON.stringify(
      {
        out: OUT,
        cumple,
        no,
        revisar,
        sinSigex,
        disc23: listaDisc,
        abiertos: listaAbiertos,
        ejemplos: {
          almeyda: pick(/ALMEYDA/),
          almonacid: pick(/ALMONACID/),
          macaya: pick(/MACAYA SILVA/),
          araneda: pick(/ARANEDA SEP/),
          sepulveda: pick(/SEP[UÚ]LVEDA RAM/),
          jara: pick(/JARA VILLEGAS/),
          parra: pick(/PARRA S/),
          cartes: pick(/CARTES D/),
        },
      },
      null,
      2
    )
  )
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
