const test = require("node:test");
const assert = require("node:assert");
const { rowsFromCsv, normalizeDistrict, parseCsv } = require("../src/services/directoryImport");

test("district spellings map to one name", () => {
  assert.equal(normalizeDistrict("TUTICORIN"), "Thoothukkudi");
  assert.equal(normalizeDistrict("Virudhunagar District"), "Virudhunagar");
  assert.equal(normalizeDistrict("Chittoor"), null);
});

test("quoted commas and new lines stay in one cell", () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, y","p\nq ""z"""'), [["a", "b"], ["x, y", 'p\nq "z"']]);
});

test("keeps only Tamil Nadu, removes duplicates, drops bad coordinates", () => {
  const csv = [
    "Hospital_Name,State,District,Pincode,Location_Coordinates,Telephone",
    'A Hospital,Tamil Nadu,Virudhunagar,626001,"9.58, 77.95",0',
    "A  HOSPITAL,Tamil Nadu,Virudhunagar,626001,,",
    'B Hospital,Tamil Nadu,Madurai,625001,"28.6, 77.2",123',
    "C Hospital,Kerala,Idukki,685501,,",
  ].join("\n");
  const { rows, stats } = rowsFromCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(stats.duplicates, 1);
  assert.equal(rows[0].lat, 9.58);
  assert.equal(rows[0].phone, "");
  assert.equal(rows[1].lat, null);
});
