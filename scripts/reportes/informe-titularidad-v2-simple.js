#!/usr/bin/env node
/**
 * Informe SIMPLE titularidad — solo los 187 nominados.
 * Uso: node scripts/reportes/informe-titularidad-v2-simple.js
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') })

const path = require('path')
const XLSX = require('xlsx')
const { normalizeRutParts, formatearRut } = require('../../src/lib/rutChileno')
const { evaluarSimple } = require('../../src/lib/titularidad-v2/evaluarSimple')
const { cargarLotePorRuts } = require('../../src/lib/titularidad-v2/cargarDecretos')

const EXCEL =
  process.env.TITULARIDAD_EXCEL ||
  '/Users/pablosantelices/Downloads/TITULARIDAD REVISION LEY CGR FINAL.xlsx'
const OUT =
  process.env.TITULARIDAD_V2_OUT ||
  '/Users/pablosantelices/Downloads/TITULARIDAD_V2_SIMPLE_187.xlsx'

function dmyToIso(s) {
  if (!s) return null
  const m = String(s)
    .trim()
    .match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`
  return null
}

;(async () => {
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
        rut_normalizado: parts?.rut_normalizado || null,
        establecimiento: r.__EMPTY_4 || null,
        jornada: r.__EMPTY_6 != null ? Number(String(r.__EMPTY_6).replace(/\D/g, '')) || null : null,
        tipo_contrato: r.__EMPTY_10 || null,
        fecha_ingreso: dmyToIso(r.__EMPTY_1),
        fecha_termino: dmyToIso(r.__EMPTY_2),
      }
    })
    .filter((r) => r.nombre && r.rut_normalizado)

  const lote = await cargarLotePorRuts(nominados.map((n) => n.rut_normalizado))

  const filas = []
  const counts = { TITULAR: 0, NO_TITULAR: 0, REVISAR: 0 }

  for (const n of nominados) {
    const data = lote.get(n.rut_normalizado) || {
      periodos: [],
      periodosAbiertos: [],
      liquidacionesYm: [],
      licenciasCount: 0,
    }
    const ev = evaluarSimple({
      nombre: n.nombre,
      rut: n.rut,
      establecimiento: n.establecimiento || data.establecimiento,
      tipoContrato: n.tipo_contrato || data.tipoContrato,
      horasPlanilla: n.jornada,
      periodos: data.periodos || [],
      periodosAbiertos: data.periodosAbiertos || [],
      liquidacionesYm: data.liquidacionesYm || [],
      licenciasCount: data.licenciasCount || 0,
      decisionManual: data.decisionManual,
      decisionNota: data.decisionNota,
    })

    const resultadoFinal = ev.decision_manual || ev.resultado
    counts[ev.resultado] = (counts[ev.resultado] || 0) + 1

    filas.push({
      N: filas.length + 1,
      Nombre: ev.nombre,
      RUT: ev.rut,
      Establecimiento: ev.establecimiento || '',
      'Tipo contrato planilla': ev.tipo_contrato || '',
      'Horas planilla': ev.horas_planilla ?? '',
      'Resultado motor': ev.resultado,
      'Decisión manual': ev.decision_manual || '',
      'Resultado final': resultadoFinal,
      Ley: ev.ley || '',
      Vía: ev.via || '',
      'Por qué': ev.porque || '',
      'De dónde sale la info (fuentes)': ev.fuentes || '',
      'Acto al 31-07-2025': ev.acto_corte || '',
      'Horas acto corte': ev.horas_acto_corte ?? '',
      'N° decretos con fechas': ev.n_decretos_con_fechas,
      'Actos sin término': ev.n_actos_abiertos,
      'Meses liq.': ev.n_liquidaciones,
      Licencias: ev.n_licencias,
      'Días continuo 4a': ev.dias_continuos_4a,
      'Meses en 6a': ev.meses_6a,
      'Huecos últimos 2 años': ev.huecos_2a || '',
      'Huecos 4 años': ev.huecos_4a || '',
      'Nota decisión': ev.decision_nota || '',
    })
  }

  const resumen = [
    { Métrica: 'Nominados (187)', Valor: nominados.length },
    { Métrica: 'TITULAR (motor)', Valor: counts.TITULAR || 0 },
    { Métrica: 'NO_TITULAR (motor)', Valor: counts.NO_TITULAR || 0 },
    { Métrica: 'REVISAR (motor)', Valor: counts.REVISAR || 0 },
    { Métrica: 'Corte', Valor: '2025-07-31 (art. 41 transitorio Ley 21.803)' },
    {
      Métrica: 'Criterio',
      Valor:
        'Solo decretos/resoluciones/contratos con fecha inicio y término (día-mes-año). Sin fechas → liquidaciones/licencias = REVISAR. Sin parámetros del motor anterior.',
    },
    { Métrica: 'Leyes', Valor: '21.803 art. 28 bis / 41 trans.; 21.176 horas extensión (si aplica)' },
    { Métrica: 'Generado', Valor: new Date().toISOString() },
    { Métrica: 'Archivo', Valor: OUT },
  ]

  const outWb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(resumen), 'Resumen')
  XLSX.utils.book_append_sheet(outWb, XLSX.utils.json_to_sheet(filas), 'Evaluación 187')
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f['Resultado motor'] === 'TITULAR')),
    'TITULAR'
  )
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f['Resultado motor'] === 'REVISAR')),
    'REVISAR'
  )
  XLSX.utils.book_append_sheet(
    outWb,
    XLSX.utils.json_to_sheet(filas.filter((f) => f['Resultado motor'] === 'NO_TITULAR')),
    'NO_TITULAR'
  )
  XLSX.writeFile(outWb, OUT)

  console.log(
    JSON.stringify(
      {
        out: OUT,
        nominados: nominados.length,
        TITULAR: counts.TITULAR || 0,
        NO_TITULAR: counts.NO_TITULAR || 0,
        REVISAR: counts.REVISAR || 0,
      },
      null,
      2
    )
  )
  process.exit(0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
