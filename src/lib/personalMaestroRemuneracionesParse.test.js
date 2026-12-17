const test = require('node:test');
const assert = require('node:assert/strict');
const XLSX = require('xlsx');
const { parseMaestroRemuneracionesExcel, columnasHaberes } = require('./personalMaestroRemuneracionesParse');

function excel(header, filas) {
  const ws = XLSX.utils.aoa_to_sheet([header, ...filas]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Hoja1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

const BASE = ['rut', 'nombre', 'nombreafp', 'salud', 'Tipo_de_Contrato', 'Ano_Remun', 'Mes_Remun'];
const baseFila = (rut) => [rut, 'PERSONA DE PRUEBA', 'AFP MODELO', 'FONASA', 'TITULARES', 2026, 4];

test('maestro con prefijo H0xx (julio en adelante): códigos tal como vienen', () => {
  const buf = excel(
    [...BASE, 'Apv_rebaja_Tributaria', 'H001 SUELDOS', 'H133 Mención BRP', 'DIF.HAB.RETROACTIVOS', '  TOTAL HABERES', 'MONTO IMPONIBLE'],
    [[...baseFila('11111111-1'), 0, 800000, 117000, 5000, 917000, 917000]]
  );
  const r = parseMaestroRemuneracionesExcel(buf);
  assert.equal(r.rows.length, 1);
  assert.deepEqual(Object.keys(r.rows[0].haberes).sort(), ['H001', 'H133']);
  assert.equal(r.rows[0].haberes.H133.monto, 117000);
  assert.equal(r.rows[0].monto_imponible, 917000);
  assert.deepEqual(r.periodo_archivo, { mes: 4, anio: 2026 });
});

test('maestro sin prefijo (enero a junio 2026): se asignan los mismos códigos por glosa', () => {
  const buf = excel(
    [
      ...BASE,
      'Apv_rebaja_Tributaria',
      'SUELDOS',
      'BRP ley 20158',
      'Asignación Prioritario Do',
      'Asignación Prioritario Docente',
      'Aporte Adicional Empleador',
      'BONO NUEVO X',
      'MOVILIZACION',
      '  TOTAL HABERES',
      'MONTO IMPONIBLE',
    ],
    [[...baseFila('11111111-1'), 0, 500000, 350000, 100000, 0, 2000, 10000, 3000, 965000, 950000]]
  );
  const r = parseMaestroRemuneracionesExcel(buf);
  const h = r.rows[0].haberes;
  assert.equal(h.H001.monto, 500000);
  assert.equal(h.H053.monto, 350000);
  assert.equal(h.H077.monto, 100000); // mismo código aunque el encabezado venga truncado
  assert.equal(h.H773.monto, 2000);
  assert.equal(h['X-BONO_NUEVO_X'].monto, 10000); // código desconocido: clave propia, no se pierde
  assert.equal(h.H011.monto, 3000);
  assert.equal(Object.keys(h).length, 6); // los montos en 0 no se guardan
  assert.equal(r.rows[0].monto_imponible, 950000);
  assert.equal(r.rows[0].total_haberes, 965000);
});

test('columnasHaberes: sin columnas de haberes devuelve vacío', () => {
  assert.deepEqual(columnasHaberes(['rut', 'nombre']), []);
});

test('periodo_archivo es null si el archivo mezcla meses', () => {
  const buf = excel(BASE, [baseFila('11111111-1'), [...baseFila('22222222-2').slice(0, 6), 5]]);
  assert.equal(parseMaestroRemuneracionesExcel(buf).periodo_archivo, null);
});
