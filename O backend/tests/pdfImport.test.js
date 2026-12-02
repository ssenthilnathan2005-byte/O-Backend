"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeTable, alignToHeader } = require("../src/services/pdfImport");

const withXs = (cells, xs) => { cells.xs = xs; return cells; };
const HEAD = withXs(["Item", "Brand", "HSN", "Qty", "Unit", "Batch", "Expiry", "Rate", "MRP", "GST %"], [10, 90, 130, 170, 195, 225, 265, 315, 360, 405]);

test("a cell that is empty in the PDF is put back in its own column", () => {
  const row = withXs(["Cough Syrup", "30049099", "24", "Bottle", "B1", "2028-06-30", "Rs 40 / Bottle", "Rs 60 / Bottle"], [10, 130, 170, 195, 225, 265, 315, 360]); // no brand, no GST
  assert.deepEqual(alignToHeader(row, HEAD.xs, 10), ["Cough Syrup", "", "30049099", "24", "Bottle", "B1", "2028-06-30", "Rs 40 / Bottle", "Rs 60 / Bottle", ""]);
});
test("a row with a missing brand is no longer dropped from the table", () => {
  const full = withXs(["Dolo Tablets", "Dolo", "30049099", "10", "Box", "B1", "2028-08-31", "Rs 700 / Box", "Rs 1300 / Box", "5"], HEAD.xs.slice());
  const noBrand = withXs(["Zinc Tablets", "30049099", "5", "Box", "B2", "2028-07-31", "Rs 450 / Box", "Rs 900 / Box", "5"], [10, 130, 170, 195, 225, 265, 315, 360, 405]);
  const out = normalizeTable([HEAD, full, noBrand]);
  assert.equal(out.length, 3);                       // header + both rows
  const bi = out[0].indexOf("Brand Name");
  assert.equal(out[1][bi], "Dolo"); assert.equal(out[2][bi], "");
  assert.equal(out[2][out[0].indexOf("Medicine Name")], "Zinc Tablets");
  assert.equal(out[2][out[0].indexOf("Batch No")], "B2");
});
test("a full row, and a notes line that does not fit the table, behave as before", () => {
  const full = withXs(["Dolo Tablets", "Dolo", "30049099", "10", "Box", "B1", "2028-08-31", "Rs 700 / Box", "Rs 1300 / Box", "5"], HEAD.xs.slice());
  const note = withXs(["Total", "1,234.00"], [10, 360]);
  const out = normalizeTable([HEAD, full, note]);
  assert.equal(out.length, 2);
});
test("a short row without positions (older callers) is still skipped, so nothing is guessed", () => {
  const plain = ["Zinc", "30049099", "5", "Box", "B2", "2028-07-31", "Rs 450 / Box", "Rs 900 / Box", "5"];
  const out = normalizeTable([HEAD.slice(), plain]);
  assert.equal(out[0][0], "Item");   // no table rows were accepted, so the original rows are returned untouched
});
