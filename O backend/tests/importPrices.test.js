"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateRow } = require("../src/services/packaging");

const TODAY = "2026-11-30";
const base = (over) => Object.assign({ name: "Test Tablets", medCategory: "Tablet", quantity: 5, quantityUnit: "Box", tabletsPerStrip: 10, stripsPerBox: 10,
  purchasePrice: 700, sellingPrice: "", expiryDate: "2028-08-31", batchNo: "B1" }, over);
const existing = (price) => ({ id: "x", name: "Test Tablets", pack_size: 10, strips_per_box: 10, selling_price: price, med_category: "Tablet", pack_unit: "strip" });
const issues = r => r.issues || [];
const find = (r, code) => issues(r).find(i => i.code === code);
const codes = r => issues(r).map(i => i.code);

test("a new medicine from an invoice has no selling price yet: the user is told to set it", () => {
  const r = evaluateRow(base({}), null, TODAY, {});
  assert.ok(find(r, "no_mrp")); assert.match(find(r, "no_mrp").msg, /selling price/i);
});
test("restock keeps the saved selling price and says so in the preview", () => {
  const r = evaluateRow(base({}), existing(100), TODAY, {});
  assert.ok(!codes(r).includes("no_mrp")); assert.match(r.preview.cost, /Selling price stays/);
});
test("restock: a selling price typed on the row does not replace the saved one, and the user is told", () => {
  const r = evaluateRow(base({ sellingPrice: 1300 }), existing(100), TODAY, {});
  const w = find(r, "selling_kept"); assert.ok(w); assert.match(w.msg, /is kept/);
  assert.match(r.preview.cost, /Selling price stays/);
});
test("restock with the same price typed: no extra warning", () => {
  const r = evaluateRow(base({ sellingPrice: 1000 }), existing(100), TODAY, {});
  assert.ok(!codes(r).includes("selling_kept"));
});
test("new medicine: a selling price typed below the purchase price is a real loss warning", () => {
  const r = evaluateRow(base({ purchasePrice: 700, sellingPrice: 500 }), null, TODAY, {});
  const w = find(r, "margin"); assert.ok(w); assert.match(w.msg, /Selling price .* lower than the purchase price/); assert.match(w.msg, /lose money/);
});
test("new medicine: a normal typed selling price has no warning", () => {
  const r = evaluateRow(base({ sellingPrice: 1000 }), null, TODAY, {});
  assert.ok(!codes(r).includes("margin")); assert.ok(!codes(r).includes("no_mrp"));
});
test("restock: a saved selling price that is empty (0) can still be filled from a typed one without warning about keeping it", () => {
  const r = evaluateRow(base({ sellingPrice: 1000 }), existing(0), TODAY, {});
  assert.ok(!codes(r).includes("selling_kept"));
});

test("missing supplier price on the invoice is flagged, so the margin is not silently empty", () => {
  const r = evaluateRow(base({ purchasePrice: "" }), null, TODAY, {});
  assert.ok(codes(r).includes("no_purchase_price"));
});
test("a restock without a price on the row keeps the saved purchase price and does not warn", () => {
  const r = evaluateRow(base({ purchasePrice: "" }), Object.assign(existing(100), { purchase_price: 70 }), TODAY, {});
  assert.ok(!codes(r).includes("no_purchase_price"));
});
