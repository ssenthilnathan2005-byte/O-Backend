"use strict";
// A supplier invoice states what the supplier charges the pharmacy. It never states the pharmacy's own selling price.
const test = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx");
const { parseImport } = require("../src/services/universalImport");

function book(aoa) { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "S"); return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }); }
const empty = v => v === null || v === undefined || v === "";

test("Rate + MRP columns: Rate is the purchase price, MRP is NOT the selling price", () => {
  const out = parseImport(book([["Medicine Name", "Qty", "Unit", "Batch No", "Expiry Date", "Rate", "MRP"], ["Dolo 650", 10, "strip", "B1", "2028-01-31", 22, 30]]), "a.xlsx");
  assert.equal(out.rows[0].purchasePrice, 22); assert.ok(empty(out.rows[0].sellingPrice));
});
test("PTR + MRP columns (common on Indian invoices): PTR is the purchase price, MRP is ignored", () => {
  const out = parseImport(book([["Item Description", "Qty", "Unit", "Batch No", "Expiry Date", "MRP", "PTR"], ["Dolo 650", 10, "strip", "B1", "2028-01-31", 30, 22]]), "b.xlsx");
  assert.equal(out.rows[0].purchasePrice, 22); assert.ok(empty(out.rows[0].sellingPrice));
});
test("only one price column, even if it is called MRP: it is what the supplier charges, so it is the purchase price", () => {
  const out = parseImport(book([["Medicine Name", "Qty", "Unit", "Batch No", "Expiry Date", "MRP"], ["Dolo 650", 10, "strip", "B1", "2028-01-31", 22]]), "c.xlsx");
  assert.equal(out.rows[0].purchasePrice, 22); assert.ok(empty(out.rows[0].sellingPrice));
});
test("only a Rate column: unchanged", () => {
  const out = parseImport(book([["Medicine Name", "Qty", "Unit", "Batch No", "Expiry Date", "Rate"], ["Dolo 650", 10, "strip", "B1", "2028-01-31", 22]]), "d.xlsx");
  assert.equal(out.rows[0].purchasePrice, 22); assert.ok(empty(out.rows[0].sellingPrice));
});
