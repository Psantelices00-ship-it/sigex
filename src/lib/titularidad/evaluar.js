/**
 * Motor de evaluación Titularidad — Ley 21.803 y Ley 21.176.
 * Secuencia art. 28 bis / observaciones CGR 2026-12 (OF196034/2026).
 * Funciones puras (sin DB).
 */

const { resolveParams21803, resolveParams21176 } = require('./params')
const {
  ventanaHasta,
  clasificarCalidad,
  decretoIlegible,
  esDirectivoCargo,
  expandirMeses,
  metricasContinuidad,
  horasVigentesEnCorte,
  parseIso,
  primerDiaHabilMarzo,
  continuidadPorDias,
  cubreFecha,
  actosQueCubren,
  addDaysIso,
  terminoEfectivo,
  mesesCompletosEnVentana,
  toDate,
} = require('./timeline')

function req(id, label, ok, detalle) {
  return { id, label, ok: !!ok, detalle: detalle || (ok ? 'Cumple' : 'No cumple') }
}

/** Ventana que termina en fechaCorte: p.ej. 2025-07-31 y 4 años → 2021-08-01. */
function inicioVentanaAnios(fechaCorte, anios) {
  const d = toDate(fechaCorte)
  if (!d) return fechaCorte
  d.setFullYear(d.getFullYear() - Number(anios))
  d.setDate(d.getDate() + 1)
  return d.toISOString().slice(0, 10)
}

function esFuenteExcel(p) {
  return String(p?.fuente || '').startsWith('excel')
}

function esActoSigex(p) {
  if (!p) return false
  if (p.doc_id) return true
  const f = String(p.fuente || '')
  return (
    f === 'resolucion_nombramiento' ||
    f === 'contrato' ||
    f === 'consolidado_antiguo' ||
    f === 'regularizacion_titularidad' ||
    f === 'decreto'
  )
}

/**
 * Meses con liquidación y sin ningún acto con término explícito que toque el mes.
 * (CGR: la liquidación sirve cuando falta el acto → REVISAR, no inventar historial.)
 */
function mesesConLiqSinActo(periodos, liqSet, desdeIso, hastaIso) {
  if (!liqSet?.size) return []
  const desdeYm = String(desdeIso).slice(0, 7)
  const hastaYm = String(hastaIso).slice(0, 7)
  const cubiertos = new Set()
  for (const p of periodos || []) {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (!ini || !fin) continue
    let y = Number(ini.slice(0, 4))
    let m = Number(ini.slice(5, 7))
    const endY = Number(fin.slice(0, 4))
    const endM = Number(fin.slice(5, 7))
    for (let guard = 0; guard < 120; guard++) {
      const ym = `${y}-${String(m).padStart(2, '0')}`
      if (ym >= desdeYm && ym <= hastaYm) cubiertos.add(ym)
      if (y === endY && m === endM) break
      m += 1
      if (m > 12) {
        m = 1
        y += 1
      }
    }
  }
  const faltantes = []
  for (const ym of liqSet) {
    if (ym < desdeYm || ym > hastaYm) continue
    if (!cubiertos.has(ym)) faltantes.push(ym)
  }
  return faltantes.sort()
}

/**
 * @param {object} data
 * @param {object[]} data.periodos
 * @param {string[]} data.liquidacionesYm
 * @param {string|null} data.cargo
 * @param {string|null} data.nombre
 * @param {string|null} data.rut
 * @param {boolean} [data.sinAntecedentesSigex]
 * @param {number|null} [data.jornadaJulio] jornada planilla a julio 2025
 * @param {string|null} [data.fechaVerificacionVigencia]
 */
function evaluar21803(data, modo = 'transitorio', fechaCorte, opts = {}) {
  const params = resolveParams21803(modo, fechaCorte, opts.anioPermanente, opts.paramsOverride)
  const liqSet = new Set(data.liquidacionesYm || [])
  const hayLiq = liqSet.size > 0
  const periodosRaw = data.periodos || []

  const actosSigex = periodosRaw.filter(esActoSigex)
  const soloExcelOVacio =
    actosSigex.length === 0 && periodosRaw.every((p) => esFuenteExcel(p) || p.fuente === 'maestro' || !p.fuente)

  // Sin antecedentes SIGEX: no inventar historial con el último contrato de planilla.
  // Sí se puede concluir NO CUMPLE si la planilla prueba falta de vigencia al 2-mar.
  if (
    (data.sinAntecedentesSigex === true || (soloExcelOVacio && !hayLiq && actosSigex.length === 0)) &&
    actosSigex.length === 0
  ) {
    const fechaVigMarzoEarly =
      parseIso(data.fechaVerificacionVigencia) ||
      parseIso(opts.fechaVerificacionVigencia) ||
      (params.modo === 'transitorio' ? primerDiaHabilMarzo(2026) : null)

    if (fechaVigMarzoEarly && periodosRaw.length) {
      const vigenteMarzo = cubreFecha(periodosRaw, fechaVigMarzoEarly, { soloContrata: true })
      if (!vigenteMarzo) {
        return baseResultado(data, params, {
          estado: 'NO CUMPLE',
          via: null,
          motivos: [
            `Sin contrato a contrata vigente al ${fechaVigMarzoEarly} (1.er día hábil de marzo)`,
          ],
          requisitos: [
            req(
              'vigente_marzo',
              `Contrato vigente al primer día hábil de marzo (${fechaVigMarzoEarly})`,
              false,
              `Sin contrato a contrata vigente al ${fechaVigMarzoEarly}`
            ),
          ],
          metricas: {
            vigenteMarzoOk: false,
            vigenteAl: fechaVigMarzoEarly,
            sinAntecedentesSigex: true,
          },
        })
      }
    }

    if (periodosRaw.length === 0 && !hayLiq) {
      return baseResultado(data, params, {
        estado: 'REVISAR',
        via: null,
        motivos: ['Sin antecedentes en SIGEX (sin designaciones/decretos ni liquidaciones). Pendiente de carga.'],
        requisitos: [
          req('antecedentes', 'Antecedentes de contrato o liquidación en SIGEX', false, 'Sin designaciones ni liquidaciones'),
        ],
        metricas: { sinAntecedentesSigex: true },
      })
    }

    return baseResultado(data, params, {
      estado: 'REVISAR',
      via: null,
      motivos: [
        'Sin antecedentes de actos en SIGEX; no se usa el contrato de planilla como historial completo. Falta cargar decretos/resoluciones.',
      ],
      requisitos: [
        req('antecedentes_sigex', 'Actos en SIGEX', false, 'Solo planilla / sin decretos extraídos'),
      ],
      metricas: { sinAntecedentesSigex: true },
      horas: null,
    })
  }

  const periodos = periodosRaw.filter((p) => {
    const cal = clasificarCalidad(p.calidad)
    if (cal === 'titular') return false
    if (cal === 'reemplazo' && !params.contarReemplazos) return false
    if (cal === 'extension' && !params.contarHorasExtension) return false
    return cal === 'contrata' || cal === 'reemplazo' || cal === 'extension' || cal === 'otro'
  })

  const periodosNorm = periodos.map((p) => ({
    ...p,
    calidad: clasificarCalidad(p.calidad) === 'otro' ? p.calidad || 'CONTRATA' : p.calidad,
  }))

  const win = ventanaHasta(params.fechaCorte, params.ventanaAnios)
  if (!win) {
    return baseResultado(data, params, {
      estado: 'REVISAR',
      motivos: [`Fecha de corte inválida: ${params.fechaCorte || '(vacía)'}`],
    })
  }

  const fechaCorteIso = params.fechaCorte
  const inicio24 = inicioVentanaAnios(fechaCorteIso, 2) // 2023-08-01
  const inicio48 = inicioVentanaAnios(fechaCorteIso, 4) // 2021-08-01
  const inicioDisc = inicioVentanaAnios(fechaCorteIso, params.ventanaAnios || 6) // 2019-08-01

  const contOpts = {
    toleranciaBrechaDias: params.toleranciaBrechaDias || 0,
    contarReemplazos: params.contarReemplazos,
    contarHorasExtension: params.contarHorasExtension,
    incluirPeriodosSostenedorAnterior: params.incluirPeriodosSostenedorAnterior,
  }

  // ——— 1. Requisitos de vigencia ———
  // Solo término explícito cuenta como vigente cierto. Acto abierto con inicio ≤ corte
  // no se presume vigente ni se descarta → REVISAR (CGR).
  const actosContrataCorteExplicitos = (periodosNorm || []).filter((p) => {
    const ini = parseIso(p.inicio)
    const fin = parseIso(p.termino)
    if (!ini || !fin) return false
    if (ini > fechaCorteIso || fin < fechaCorteIso) return false
    const cal = clasificarCalidad(p.calidad)
    return cal === 'contrata' || cal === 'reemplazo' || cal === 'extension' || cal === 'otro'
  })
  const actosAbiertosPosibleCorte = (periodosNorm || []).filter((p) => {
    if (parseIso(p.termino)) return false
    const ini = parseIso(p.inicio)
    if (!ini || ini > fechaCorteIso) return false
    const cal = clasificarCalidad(p.calidad)
    return cal === 'contrata' || cal === 'reemplazo' || cal === 'extension' || cal === 'otro'
  })
  const tieneContrataCorte = actosContrataCorteExplicitos.length > 0
  const corteYm = String(fechaCorteIso).slice(0, 7)
  const liqEnCorte = liqSet.has(corteYm)
  const posibleVigenciaCorteSinConfirmar =
    !tieneContrataCorte && (actosAbiertosPosibleCorte.length > 0 || liqEnCorte)

  const fechaVigMarzo =
    parseIso(data.fechaVerificacionVigencia) ||
    parseIso(opts.fechaVerificacionVigencia) ||
    parseIso(params.modos?.transitorio?.fechaVerificacionVigencia) ||
    (params.modo === 'transitorio' ? primerDiaHabilMarzo(2026) : null)

  let vigenteMarzoOk = true
  let vigenteMarzoDetalle = 'No exigible en este modo'
  let actosVigenciaMarzo = []
  let posibleVigenciaMarzoSinConfirmar = false
  if (fechaVigMarzo) {
    vigenteMarzoOk = cubreFecha(periodosNorm, fechaVigMarzo, { soloContrata: true })
    actosVigenciaMarzo = actosQueCubren(periodosNorm, fechaVigMarzo, { soloContrata: true })
    if (!vigenteMarzoOk) {
      const abiertosMarzo = (periodosNorm || []).filter((p) => {
        if (parseIso(p.termino)) return false
        const ini = parseIso(p.inicio)
        return ini && ini <= fechaVigMarzo
      })
      posibleVigenciaMarzoSinConfirmar = abiertosMarzo.length > 0
    }
    vigenteMarzoDetalle = vigenteMarzoOk
      ? `Contratado al ${fechaVigMarzo}`
      : posibleVigenciaMarzoSinConfirmar
        ? `Acto sin término que podría cubrir el ${fechaVigMarzo}; confirmar`
        : `Sin contrato a contrata vigente al ${fechaVigMarzo} (1.er día hábil de marzo)`
  }

  // ——— 2–3. Continuidad últimos 2 años (siempre) ———
  const cont24 = continuidadPorDias(periodosNorm, inicio24, fechaCorteIso, contOpts)
  const huecos24ConAbiertos = (cont24.huecos || []).filter((h) =>
    /posible cobertura en actos abiertos/i.test(h)
  )
  const abiertosQuePuedenCubrir = []
  for (const p of periodosNorm) {
    if (parseIso(p.termino)) continue
    const ini = parseIso(p.inicio)
    if (!ini) continue
    abiertosQuePuedenCubrir.push({
      n_decreto: p.n_decreto || null,
      inicio: ini,
      fuente: p.fuente || null,
      establecimiento: p.establecimiento || null,
      etiqueta: [p.n_decreto ? `N° ${p.n_decreto}` : null, ini, p.fuente].filter(Boolean).join(' '),
    })
  }

  // ——— 4. Vía continua ———
  const cont48 = continuidadPorDias(periodosNorm, inicio48, fechaCorteIso, contOpts)
  const viaContinuaOk = cont48.ok

  // ——— 5. Vía discontinua (solo si falla continua) ———
  const disc = mesesCompletosEnVentana(periodosNorm, inicioDisc, fechaCorteIso, {
    ...contOpts,
    mesesMin: params.mesesDiscontinuosMin,
    corte2AniosIso: inicio24,
  })
  const viaDiscontinuaOk = !viaContinuaOk && disc.ok
  const viaDiscontinuaRevisarDias = !viaContinuaOk && disc.soloConDiasSueltos

  // Meses (informativos / planilla): completos fecha-a-fecha en ventana 6 años
  const mesesCompletosVentana = disc.meses
  // Racha continua informativa (días→meses aproximados solo display legacy)
  const mesesMap = expandirMeses(periodosNorm, liqSet, {
    incluirPeriodosSostenedorAnterior: params.incluirPeriodosSostenedorAnterior,
    contarReemplazos: params.contarReemplazos,
    contarHorasExtension: params.contarHorasExtension,
    hastaIso: fechaCorteIso,
  })
  const met = metricasContinuidad(mesesMap, win.desdeYm, win.hastaYm, {
    criterioMesParcial: 'solo_contrato',
    exigirLiquidacion: false,
  })

  // ——— Horas ———
  const vigente = horasVigentesEnCorte(
    periodosNorm,
    fechaCorteIso,
    (cal) => ['contrata', 'extension', 'otro'].includes(cal),
    { topeHoras: null }
  )
  const vigenteReemplazo = horasVigentesEnCorte(
    periodosNorm,
    fechaCorteIso,
    (cal) => cal === 'reemplazo',
    { topeHoras: null }
  )
  const esDirectivo = esDirectivoCargo(data.cargo, params.cargosDirectivos)
  const horasOkMin = (vigente.horas || 0) >= params.horasMinimas
  const horasSobre44 = (vigente.horas || 0) > 44
  const jornadaJulio =
    data.jornadaJulio != null && Number.isFinite(Number(data.jornadaJulio))
      ? Number(data.jornadaJulio)
      : null
  const horasNoCoincidenJornada =
    jornadaJulio != null && Number(vigente.horas || 0) !== jornadaJulio

  // Solo actos usados en horas al corte, o períodos cuya única evidencia tiene N° OCR basura
  const actosIlegibles = (vigente.actos || []).filter((a) => a.n_decreto_ilegible || decretoIlegible(a.n_decreto))
  const hayDecretoIlegibleSolo =
    actosIlegibles.length === 0 &&
    periodosNorm.some((p) => {
      if (p.n_decreto == null || !decretoIlegible(p.n_decreto) || !parseIso(p.inicio)) return false
      const ini = parseIso(p.inicio)
      const fin = parseIso(p.termino)
      if (!fin) return false
      // ¿Hay otro acto legible que cubra el mismo tramo?
      const gemeloLegible = periodosNorm.some(
        (o) =>
          o !== p &&
          parseIso(o.inicio) &&
          parseIso(o.termino) &&
          !decretoIlegible(o.n_decreto) &&
          parseIso(o.inicio) <= fin &&
          parseIso(o.termino) >= ini
      )
      return !gemeloLegible
    })
  const hayDecretoIlegible = actosIlegibles.length > 0 || hayDecretoIlegibleSolo

  // ——— Decisión en orden art. 28 bis ———
  const requisitos = [
    req(
      'contrata_corte',
      `Acto a contrata vigente al ${fechaCorteIso}`,
      tieneContrataCorte,
      tieneContrataCorte ? `Vigente al ${fechaCorteIso}` : `Sin decreto a contrata vigente al ${fechaCorteIso}`
    ),
    req(
      'vigente_marzo',
      `Contrato vigente al primer día hábil de marzo (${fechaVigMarzo || 'n/a'})`,
      vigenteMarzoOk,
      vigenteMarzoDetalle
    ),
    req(
      'continuidad_24',
      `Dos últimos años cubiertos sin huecos (${inicio24} → ${fechaCorteIso})`,
      cont24.ok,
      cont24.ok
        ? `Cubre ${inicio24} → ${fechaCorteIso}`
        : (cont24.huecos || []).join('; ') || 'Hay interrupción en los últimos 2 años'
    ),
    req(
      'via_continua',
      `Vía continua: cadena sin huecos ${inicio48} → ${fechaCorteIso}`,
      viaContinuaOk,
      viaContinuaOk
        ? `Cubre ${inicio48} → ${fechaCorteIso}`
        : (cont48.huecos || []).join('; ') || 'No cubre vía continua'
    ),
    req(
      'via_discontinua',
      `Vía discontinua: ≥ ${params.mesesDiscontinuosMin} meses completos (${inicioDisc} → ${fechaCorteIso})`,
      viaContinuaOk ? true : viaDiscontinuaOk,
      viaContinuaOk
        ? 'No aplica (vía continua OK)'
        : viaDiscontinuaOk
          ? `${mesesCompletosVentana} meses completos`
          : viaDiscontinuaRevisarDias
            ? `${mesesCompletosVentana} meses + ${disc.diasSueltos} días sueltos (REVISAR)`
            : `${mesesCompletosVentana} meses completos (días sueltos: ${disc.diasSueltos})`
    ),
    req(
      'horas',
      `Horas a contrata al corte (sin tope; reemplazo aparte)`,
      horasOkMin,
      `Contrata/extensión: ${vigente.horas}; reemplazo: ${vigenteReemplazo.horas}` +
        (jornadaJulio != null ? `; jornada julio: ${jornadaJulio}` : '')
    ),
  ]

  const motivos = []
  let estado = 'CUMPLE'
  let via = null
  let antecedenteFaltante = null
  let vigenciaOk = true

  // 1) Vigencia
  if (!tieneContrataCorte) {
    vigenciaOk = false
    if (posibleVigenciaCorteSinConfirmar) {
      estado = 'REVISAR'
      const acto = actosAbiertosPosibleCorte[0]
      motivos.push(
        acto
          ? `Acto sin fecha de término que podría estar vigente al ${fechaCorteIso}; confirmar: ${[
              acto.n_decreto ? `N° ${acto.n_decreto}` : null,
              parseIso(acto.inicio),
              acto.fuente,
            ]
              .filter(Boolean)
              .join(' ')}`
          : `Hay liquidación en ${corteYm} sin acto con término explícito vigente al ${fechaCorteIso}; falta el decreto/resolución`
      )
      antecedenteFaltante = acto
        ? [acto.n_decreto ? `N° ${acto.n_decreto}` : null, parseIso(acto.inicio)].filter(Boolean).join(' ')
        : `Acto o liquidación a confirmar al ${fechaCorteIso}`
    } else {
      estado = 'NO CUMPLE'
      motivos.push(`Sin decreto vigente al ${fechaCorteIso}`)
    }
  }
  if (fechaVigMarzo && !vigenteMarzoOk) {
    vigenciaOk = false
    if (posibleVigenciaMarzoSinConfirmar) {
      if (estado !== 'NO CUMPLE') estado = 'REVISAR'
      motivos.push(vigenteMarzoDetalle)
      antecedenteFaltante = antecedenteFaltante || `Acto sin término a confirmar al ${fechaVigMarzo}`
    } else {
      // No degradar un REVISAR por datos incompletos al corte (liq/acto abierto)
      if (estado !== 'REVISAR') estado = 'NO CUMPLE'
      motivos.push(vigenteMarzoDetalle)
    }
  }

  // 2) Dos últimos años — siempre (si vigencia explícita OK)
  if (vigenciaOk) {
    if (!cont24.ok) {
      if (huecos24ConAbiertos.length || (abiertosQuePuedenCubrir.length && (cont24.huecos || []).length)) {
        estado = 'REVISAR'
        const acto = huecos24ConAbiertos[0] || abiertosQuePuedenCubrir[0]?.etiqueta
        antecedentesMsg(
          motivos,
          `Posible cobertura en actos abiertos; confirmar término. ${(cont24.huecos || []).join('; ')}`
        )
        antecedenteFaltante = acto || 'Acto sin fecha de término a confirmar'
      } else {
        const liqSinActo24 = mesesConLiqSinActo(periodosNorm, liqSet, inicio24, fechaCorteIso)
        if (liqSinActo24.length) {
          estado = 'REVISAR'
          motivos.push(
            `Hay liquidación sin acto en ${liqSinActo24.slice(0, 6).join(', ')}${liqSinActo24.length > 6 ? '…' : ''}; confirmar decretos. Huecos: ${(cont24.huecos || []).join('; ')}`
          )
          antecedenteFaltante = `Acto faltante (${liqSinActo24[0]})`
        } else {
          estado = 'NO CUMPLE'
          motivos.push(`Sin continuidad en los dos últimos años: ${(cont24.huecos || []).join('; ')}`)
        }
      }
    }
  }

  // 3–4) Vías (solo si vigencia + 24m OK)
  if (vigenciaOk && cont24.ok && estado === 'CUMPLE') {
    const huecosAbiertos48 = (cont48.huecos || []).filter((h) => /posible cobertura/i.test(h))
    if (viaContinuaOk) {
      via = 'continua'
    } else if (viaDiscontinuaOk) {
      via = 'discontinua'
      // CGR: si un acto abierto podría tapar hueco de la vía continua, confirmar antes
      // (p. ej. Contreras Aedo / Decreto N.° 1755).
      if (huecosAbiertos48.length) {
        estado = 'REVISAR'
        motivos.push(`Posible cobertura en actos abiertos; confirmar término. ${huecosAbiertos48.join('; ')}`)
        antecedenteFaltante = huecosAbiertos48[0]
      }
    } else if (viaDiscontinuaRevisarDias) {
      estado = 'REVISAR'
      via = 'discontinua'
      motivos.push(
        `Llega a ${params.mesesDiscontinuosMin} meses solo juntando días sueltos (${mesesCompletosVentana} meses + ${disc.diasSueltos} días). Confirmar cómputo.`
      )
      antecedenteFaltante = 'Cómputo de meses con días sueltos de distintos períodos'
    } else if (huecosAbiertos48.length || abiertosQuePuedenCubrir.length > 0) {
      // Acto sin término: no presumir ni descartar — REVISAR para confirmar
      estado = 'REVISAR'
      motivos.push(
        huecosAbiertos48.length
          ? `Posible cobertura en actos abiertos; confirmar término. ${huecosAbiertos48.join('; ')}`
          : `Hay actos sin fecha de término que podrían completar la antigüedad (${mesesCompletosVentana}/${params.mesesDiscontinuosMin} meses con términos explícitos). Confirmar: ${abiertosQuePuedenCubrir
              .slice(0, 3)
              .map((a) => a.etiqueta)
              .join('; ')}`
      )
      antecedenteFaltante =
        huecosAbiertos48[0] || abiertosQuePuedenCubrir[0]?.etiqueta || 'Acto sin fecha de término a confirmar'
    } else {
      const liqSinActoDisc = mesesConLiqSinActo(periodosNorm, liqSet, inicioDisc, fechaCorteIso)
      if (liqSinActoDisc.length && mesesCompletosVentana < params.mesesDiscontinuosMin) {
        estado = 'REVISAR'
        motivos.push(
          `Hay liquidación sin acto en ${liqSinActoDisc.slice(0, 6).join(', ')}${liqSinActoDisc.length > 6 ? '…' : ''}; podrían completar antigüedad (${mesesCompletosVentana}/${params.mesesDiscontinuosMin}). Confirmar decretos.`
        )
        antecedenteFaltante = `Acto faltante (${liqSinActoDisc[0]})`
      } else {
        estado = 'NO CUMPLE'
        motivos.push(
          `No cumple vía continua (${inicio48}→${fechaCorteIso}) ni discontinua (${mesesCompletosVentana}/${params.mesesDiscontinuosMin} meses completos; días sueltos: ${disc.diasSueltos})`
        )
        if ((cont48.huecos || []).length) {
          motivos.push(`Huecos vía continua: ${(cont48.huecos || []).join('; ')}`)
        }
      }
    }
  }

  // REVISAR por datos (no convierte NO CUMPLE de vigencia)
  if (hayDecretoIlegible && estado === 'CUMPLE') {
    estado = 'REVISAR'
    motivos.push('Número de acto ilegible o OCR dudoso (p. ej. N.° 2); confirmar decreto')
    antecedenteFaltante = antecedenteFaltante || 'Número de acto ilegible'
  }

  if ((horasSobre44 || horasNoCoincidenJornada) && estado === 'CUMPLE') {
    estado = 'REVISAR'
    if (horasSobre44) {
      motivos.push(`Horas a contrata ${vigente.horas} > 44; revisar deduplicación / modificaciones`)
    }
    if (horasNoCoincidenJornada) {
      motivos.push(`Horas calculadas ${vigente.horas} ≠ jornada julio ${jornadaJulio}`)
    }
    antecedenteFaltante = antecedenteFaltante || 'Conciliación de horas / jornada'
  }

  const motivosUniq = [...new Set(motivos)]
  const actosDetalle = (vigente.actos || []).map((a) => a.etiqueta || `${a.inicio} ${a.horas}h`).join(' | ')

  return {
    ley: '21803',
    modo: params.modo,
    fechaCorte: params.fechaCorte,
    vigenciaTitularidad: params.vigenciaTitularidad,
    nombre: data.nombre || null,
    rut: data.rut || null,
    estado,
    via,
    motivos: estado === 'CUMPLE' ? [] : motivosUniq,
    antecedenteFaltante: estado === 'REVISAR' ? antecedenteFaltante : null,
    requisitos,
    metricas: {
      via,
      mesesCompletosVentana,
      diasSueltosVentana: disc.diasSueltos,
      mesesContinuosMax: met.mesesContinuosMax,
      mesesTotalesVentana: met.mesesTotalesVentana,
      cubreUltimos24Meses: cont24.ok,
      continuidad24_inicio: cont24.inicioCadena,
      continuidad24_huecos: cont24.huecos || [],
      continuidad48_ok: viaContinuaOk,
      continuidad48_huecos: cont48.huecos || [],
      viaContinuaOk,
      viaDiscontinuaOk,
      iniciosTardiosMarzo: [], // ya no son causal propia; quedan como huecos
      horasVigentesCorte: vigente.horas,
      horasReemplazoCorte: vigenteReemplazo.horas,
      actosHorasCorte: vigente.actos || [],
      actosReemplazoCorte: vigenteReemplazo.actos || [],
      actosDetalle,
      establecimientos: vigente.establecimientos,
      vigenteAl: fechaVigMarzo,
      vigenteMarzoOk: fechaVigMarzo ? vigenteMarzoOk : null,
      actosVigenciaMarzo,
      actosAbiertos: abiertosQuePuedenCubrir,
      puentes41Bis: cont24.puentes41Bis || [],
      ventana24: { desde: inicio24, hasta: fechaCorteIso },
      ventanaContinua: { desde: inicio48, hasta: fechaCorteIso },
      ventanaDiscontinua: { desde: inicioDisc, hasta: fechaCorteIso },
    },
    esDirectivo,
    horas: vigente.horas,
    horasReemplazo: vigenteReemplazo.horas,
    establecimiento: vigente.establecimientos.join(' / ') || data.establecimiento || null,
    timeline: met.timeline,
    params,
    inconsistenciaLiq: false,
  }
}

function antecedentesMsg(motivos, msg) {
  motivos.push(msg)
}

function baseResultado(data, params, extra) {
  return {
    ley: '21803',
    modo: params.modo,
    fechaCorte: params.fechaCorte,
    vigenciaTitularidad: params.vigenciaTitularidad,
    nombre: data.nombre || null,
    rut: data.rut || null,
    estado: extra.estado || 'REVISAR',
    via: extra.via || null,
    motivos: extra.motivos || [],
    antecedenteFaltante: extra.antecedenteFaltante || null,
    requisitos: extra.requisitos || [],
    metricas: extra.metricas || {},
    esDirectivo: false,
    horas: extra.horas !== undefined ? extra.horas : null,
    horasReemplazo: 0,
    establecimiento: data.establecimiento || null,
    timeline: [],
    params,
  }
}

function evaluar21176(data, modo = 'inciso2', fechaCorte, opts = {}) {
  const params = resolveParams21176(modo, fechaCorte, opts.paramsOverride)
  const liqSet = new Set(data.liquidacionesYm || [])
  const hayLiq = liqSet.size > 0

  const todos = data.periodos || []
  const titulares = todos.filter((p) => clasificarCalidad(p.calidad) === 'titular')
  const extensiones = todos.filter((p) => {
    const cal = clasificarCalidad(p.calidad)
    return cal === 'extension' || cal === 'contrata' || cal === 'reemplazo'
  })

  const titularCorte =
    titulares.some((p) => {
      const ini = parseIso(p.inicio)
      const fin = parseIso(p.termino) || params.fechaCorte
      return ini && ini <= params.fechaCorte && fin >= params.fechaCorte
    }) || clasificarCalidad(data.tipoContratoFicha) === 'titular'

  const horasTitulares = horasVigentesEnCorte(titulares, params.fechaCorte, () => true).horas
  const horasTit = horasTitulares || Number(data.horasTitularesFicha) || 0
  const extVig = horasVigentesEnCorte(extensiones, params.fechaCorte, () => true)

  const winAnios = Math.ceil(params.mesesDiscontinuosMin / 12) + 2
  const win = ventanaHasta(params.fechaCorte, winAnios)
  if (!win) {
    return {
      ley: '21176',
      modo: params.modo,
      fechaCorte: params.fechaCorte,
      nombre: data.nombre || null,
      rut: data.rut || null,
      estado: 'REVISAR',
      motivos: [`Fecha de corte inválida: ${params.fechaCorte || '(vacía)'}`],
      requisitos: [],
      metricas: {},
      esDirectivo: false,
      horas: null,
      establecimiento: data.establecimiento || null,
      timeline: [],
      params,
    }
  }
  const mesesMap = expandirMeses(extensiones, liqSet, {
    incluirPeriodosSostenedorAnterior: params.incluirPeriodosSostenedorAnterior,
    contarReemplazos: true,
    contarHorasExtension: true,
  })
  const met = metricasContinuidad(mesesMap, win.desdeYm, win.hastaYm, {
    criterioMesParcial: 'solo_contrato',
    exigirLiquidacion: false,
  })

  const antigüedadOk =
    met.mesesContinuosMax >= params.mesesContinuosMin ||
    met.mesesTotalesVentana >= params.mesesDiscontinuosMin

  const horasTitOk = horasTit >= (params.horasTitularesMinimas || 0)
  const tieneExtension = (extVig.horas || 0) > 0
  const esDirectivo = esDirectivoCargo(data.cargo, params.cargosDirectivos)
  const dobleImputacion = data.horasYaTitularizadas === true

  const requisitos = [
    req('titular_corte', 'Calidad titular vigente a la fecha de corte', titularCorte),
    req('extension', 'Horas de extensión a contrata vigentes al corte', tieneExtension, `Horas extensión al corte: ${extVig.horas}`),
    req(
      'antiguedad_ext',
      `Antigüedad en extensión ≥ ${params.mesesContinuosMin} cont. o ${params.mesesDiscontinuosMin} disc.`,
      antigüedadOk,
      `Continuos máx: ${met.mesesContinuosMax}; totales: ${met.mesesTotalesVentana}`
    ),
    req('horas_titulares', `Horas titulares mínimas (${params.horasTitularesMinimas})`, horasTitOk, `Horas titulares: ${horasTit}`),
    req(
      'doble',
      'Sin doble imputación de las mismas horas',
      !dobleImputacion,
      dobleImputacion ? 'Horas ya titularizadas por otra ley' : 'Sin marca de doble imputación'
    ),
  ]

  const motivos = []
  let estado = 'CUMPLE'
  if (!titularCorte) motivos.push('Sin calidad titular vigente a la fecha de corte')
  if (!tieneExtension) motivos.push('Sin horas de extensión a contrata vigentes al corte')
  if (!antigüedadOk) {
    motivos.push(
      `Antigüedad en extensión insuficiente: ${met.mesesTotalesVentana} meses (req. ${params.mesesDiscontinuosMin} disc. / ${params.mesesContinuosMin} cont.)`
    )
  }
  if (!horasTitOk) {
    motivos.push(`Horas titulares ${horasTit} (se requieren ≥ ${params.horasTitularesMinimas})`)
  }

  if (motivos.length) estado = 'NO CUMPLE'

  if (dobleImputacion) {
    estado = 'REVISAR'
    motivos.unshift('Posible doble imputación: horas ya titularizadas por otra ley')
  } else if (data.horasYaTitularizadas == null && estado === 'CUMPLE') {
    estado = 'REVISAR'
    motivos.unshift('No hay dato de si esas horas ya se titularizaron por otra ley')
  } else if (
    estado === 'CUMPLE' &&
    extensiones.length &&
    (!hayLiq || met.timeline.some((t) => t.raw?.conContrato && !t.raw?.conLiquidacion))
  ) {
    estado = 'REVISAR'
    motivos.unshift('Meses con extensión/decreto sin liquidación de respaldo')
  }

  return {
    ley: '21176',
    modo: params.modo,
    fechaCorte: params.fechaCorte,
    nombre: data.nombre || null,
    rut: data.rut || null,
    estado,
    motivos: [...new Set(motivos)],
    requisitos,
    metricas: {
      mesesContinuosMax: met.mesesContinuosMax,
      mesesTotalesVentana: met.mesesTotalesVentana,
      horasExtensionCorte: extVig.horas,
      horasTitulares: horasTit,
      establecimientos: extVig.establecimientos,
    },
    esDirectivo,
    horas: extVig.horas,
    establecimiento: extVig.establecimientos.join(' / ') || data.establecimiento || null,
    timeline: met.timeline,
    params,
  }
}

function evaluarTitularidad(ley, modo, fechaCorte, data, opts = {}) {
  if (String(ley) === '21176' || String(ley) === '21.176') {
    return evaluar21176(data, modo || 'inciso2', fechaCorte, opts)
  }
  return evaluar21803(data, modo || 'transitorio', fechaCorte, opts)
}

module.exports = {
  evaluarTitularidad,
  evaluar21803,
  evaluar21176,
}
