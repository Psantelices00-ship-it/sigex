#!/usr/bin/env node
/**
 * Reprocesa los maestros de remuneraciones de enero a junio 2026 (cargados antes de la migración 028, por eso
 * quedaron sin monto imponible ni haberes y el robot LME los marcaba como "faltantes").
 *
 * Por defecto es SOLO SIMULACIÓN: no guarda nada. Con --apply escribe en la base.
 *
 *   node scripts/reprocesar-maestros-lme.js                 # respaldo + simulación (no escribe)
 *   node scripts/reprocesar-maestros-lme.js --apply         # respaldo + escribe (solo con OK del usuario)
 *   node scripts/reprocesar-maestros-lme.js --meses 4,5     # limita a algunos meses
 *
 * Qué hace:
 *  1. RESPALDO (siempre, antes de todo): guarda en tmp/respaldo-maestros-lme-<fecha>/ el período y todas sus filas
 *     tal como están hoy en la base. Es solo lectura.
 *  2. Por mes: lee el Excel, verifica que el archivo declare ese mismo mes (Mes_Remun/Ano_Remun), compara contra
 *     lo que hay en la base y simula la importación completa dentro de una transacción con ROLLBACK
 *     (así también se detectan errores de INSERT sin guardar nada).
 *  3. Con --apply: cada mes se reemplaza en UNA transacción (si falla, el mes queda como estaba). Reimportar un mes
 *     reemplaza sus filas, no las duplica. Un mes con archivo equivocado NO se aplica.
 *
 * No imprime RUT ni nombres: solo conteos.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const db = require('../src/db');
const { parseMaestroRemuneracionesExcel } = require('../src/lib/personalMaestroRemuneracionesParse');
const { importarMaestro } = require('../src/lib/personalMaestroRemuneracionesImport');

const DL = path.join(os.homedir(), 'Downloads');
const ANIO = 2026;
// Ojo: "MAESTROS /maestro abril 2026.xlsx" es un duplicado del de marzo: NO usarlo. El de abril es el de Downloads.
const ARCHIVOS = {
  1: path.join(DL, 'MAESTROS ', 'MAESTRO ENERO 2026.xlsx'),
  2: path.join(DL, 'MAESTROS ', 'MAESTRO FEBRERO 2026.xlsx'),
  3: path.join(DL, 'MAESTROS ', 'Maestro remneraciones marzo 26.xlsx'),
  4: path.join(DL, 'maestro de abril 2026.xlsx'),
  5: path.join(DL, 'mayo matriz.xlsx'),
  6: path.join(DL, 'MAESTROS ', 'maestro junio 2026.xlsx'),
};

const CAMPOS = [
  'fondo', 'salud', 'tipo_contrato', 'imposiciones', 'seg_cesantia_emp', 'sueldos',
  'nombre', 'planta', 'cargo_especifico', 'ubicacion', 'fecha_ingreso', 'jubilado', 'cotiza_desahucio',
  'dias_trabajados', 'monto_imponible', 'monto_imp_desahucio', 'total_haberes', 'haberes',
  'fecha_documento', 'fecha_fin',
];

function norm(campo, v) {
  if (v == null || v === '') return null;
  if (campo === 'haberes') {
    const o = typeof v === 'string' ? JSON.parse(v) : v;
    return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k].monto]));
  }
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  if (typeof v === 'boolean') return v;
  if (/^(imposiciones|seg_cesantia_emp|sueldos|dias_trabajados|monto_.*|total_haberes)$/.test(campo)) return Number(v);
  return String(v).trim();
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function respaldar(meses, carpeta) {
  fs.mkdirSync(carpeta, { recursive: true });
  const manifiesto = [];
  for (const mes of meses) {
    const p = await db.query(
      'SELECT * FROM personal_maestro_remuneraciones_periodos WHERE mes = $1 AND anio = $2',
      [mes, ANIO]
    );
    const periodo = p.rows[0] || null;
    const filas = periodo
      ? (await db.query('SELECT * FROM personal_maestro_remuneraciones WHERE periodo_id = $1', [periodo.id])).rows
      : [];
    const archivo = path.join(carpeta, `maestro-${ANIO}-${String(mes).padStart(2, '0')}.json`);
    const contenido = JSON.stringify({ periodo, filas }, null, 0);
    fs.writeFileSync(archivo, contenido);
    manifiesto.push({ mes, anio: ANIO, existe: !!periodo, filas: filas.length, archivo: path.basename(archivo), sha256: sha256(contenido) });
  }
  fs.writeFileSync(path.join(carpeta, 'manifiesto.json'), JSON.stringify(manifiesto, null, 2));
  return manifiesto;
}

async function analizarMes(mes) {
  const archivo = ARCHIVOS[mes];
  const res = { mes, anio: ANIO, archivo: path.basename(archivo), problemas: [] };
  if (!fs.existsSync(archivo)) {
    res.problemas.push('archivo no encontrado');
    return res;
  }
  const buf = fs.readFileSync(archivo);
  res.archivo_sha256 = sha256(buf).slice(0, 16);
  const parsed = parseMaestroRemuneracionesExcel(buf);
  res.filas_archivo = parsed.rows.length;
  res.errores_parse = parsed.errores.length;
  res.duplicados_omitidos = parsed.duplicados_omitidos;
  res.periodo_archivo = parsed.periodo_archivo;
  if (!parsed.periodo_archivo) res.problemas.push('el archivo no declara un único período (Mes_Remun/Ano_Remun)');
  else if (parsed.periodo_archivo.mes !== mes || parsed.periodo_archivo.anio !== ANIO) {
    res.problemas.push(
      `el archivo declara ${parsed.periodo_archivo.mes}/${parsed.periodo_archivo.anio} pero se iba a cargar como ${mes}/${ANIO}`
    );
  }
  if (!parsed.rows.length) {
    res.problemas.push('sin filas válidas');
    return res;
  }

  // Estado actual
  const p = await db.query(
    'SELECT id FROM personal_maestro_remuneraciones_periodos WHERE mes = $1 AND anio = $2',
    [mes, ANIO]
  );
  const actual = p.rows[0]
    ? (await db.query('SELECT * FROM personal_maestro_remuneraciones WHERE periodo_id = $1', [p.rows[0].id])).rows
    : [];
  res.filas_en_base = actual.length;
  const porRut = new Map(actual.map((r) => [r.rut_normalizado, r]));
  const nuevos = new Map(parsed.rows.map((r) => [r.rut_normalizado, r]));
  res.funcionarios_agregados = [...nuevos.keys()].filter((k) => !porRut.has(k)).length;
  res.funcionarios_quitados = [...porRut.keys()].filter((k) => !nuevos.has(k)).length;

  let conCambioExistente = 0;
  let valoresExistentesModificados = 0;
  let conValoresNuevos = 0;
  const modificadosPorCampo = {};
  for (const [rut, n] of nuevos) {
    const a = porRut.get(rut);
    if (!a) continue;
    let cambio = false;
    let nuevo = false;
    for (const c of CAMPOS) {
      const va = norm(c, a[c]);
      const vn = norm(c, n[c]);
      if (va == null && vn != null) nuevo = true;
      else if (va != null && JSON.stringify(va) !== JSON.stringify(vn)) {
        cambio = true;
        valoresExistentesModificados += 1;
        modificadosPorCampo[c] = (modificadosPorCampo[c] || 0) + 1;
      }
    }
    if (cambio) conCambioExistente += 1;
    if (nuevo) conValoresNuevos += 1;
  }
  res.funcionarios_con_valor_existente_modificado = conCambioExistente;
  res.valores_existentes_modificados = valoresExistentesModificados;
  res.modificados_por_campo = modificadosPorCampo;
  res.funcionarios_con_valores_nuevos = conValoresNuevos;

  // Calidad del detalle que se va a guardar
  const conDetalle = parsed.rows.filter((r) => r.monto_imponible != null || r.haberes).length;
  const codigosX = new Set();
  for (const r of parsed.rows) for (const k of Object.keys(r.haberes || {})) if (k.startsWith('X-')) codigosX.add(k);
  res.filas_con_detalle = conDetalle;
  res.haberes_sin_codigo_conocido = [...codigosX];

  // Simulación completa de la importación (se deshace con ROLLBACK)
  try {
    const sim = await importarMaestro({
      rows: parsed.rows,
      mes,
      anio: ANIO,
      nombreArchivo: path.basename(archivo),
      usuarioLogin: 'simulacion',
      simular: true,
    });
    res.simulacion = { ok: true, registros: sim.registros, maestro_completo: sim.maestro_completo };
  } catch (e) {
    res.simulacion = { ok: false, error: e.message };
    res.problemas.push(`la simulación falló: ${e.message}`);
  }
  res._parsed = parsed;
  return res;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const i = process.argv.indexOf('--meses');
  const meses = (i > 0 ? process.argv[i + 1].split(',').map(Number) : [1, 2, 3, 4, 5, 6]).filter((m) => ARCHIVOS[m]);

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const carpeta = path.join(__dirname, '..', 'tmp', `respaldo-maestros-lme-${ts}`);
  const manifiesto = await respaldar(meses, carpeta);
  console.log(`Respaldo guardado en ${carpeta}`);
  console.table(manifiesto);

  const informe = [];
  for (const mes of meses) {
    const r = await analizarMes(mes);
    informe.push(r);
  }

  const limpio = informe.map(({ _parsed, ...resto }) => resto);
  fs.writeFileSync(path.join(carpeta, 'informe-simulacion.json'), JSON.stringify(limpio, null, 2));
  console.log(JSON.stringify(limpio, null, 2));

  if (!apply) {
    console.log('\nSIMULACIÓN: no se guardó nada en la base. Para escribir: --apply (con OK del usuario).');
    return;
  }

  const bloqueados = informe.filter((r) => r.problemas.length);
  if (bloqueados.length) {
    console.log(`\nNo se aplican los meses con problemas: ${bloqueados.map((r) => r.mes).join(', ')}`);
  }
  for (const r of informe.filter((x) => !x.problemas.length)) {
    const out = await importarMaestro({
      rows: r._parsed.rows,
      mes: r.mes,
      anio: ANIO,
      nombreArchivo: r.archivo,
      usuarioLogin: 'reproceso_lme_2026',
    });
    console.log(`Mes ${r.mes}: aplicado (${out.registros} filas, maestro_completo=${out.maestro_completo})`);
  }
}

main()
  .catch((e) => {
    console.error('ERROR:', e.message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
