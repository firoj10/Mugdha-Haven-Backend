import { Router } from "express";
import { z } from "zod";
import { parse } from "../lib/http.js";
import { money } from "../lib/money.js";
import {
  collectDue, createCustomer, customerLedger, getCustomer, listCustomers, searchCustomers, updateCustomer,
} from "../lib/pos/customers.js";
import { bdPhone, intId, keyset, personName } from "../lib/validators.js";
import { requirePermission } from "../middleware/auth.js";

export const customers = Router();

customers.get("/", requirePermission("customers.view"), async (req, res) => {
  const f = parse(
    z.object({ ...keyset, q: z.string().trim().max(60).optional(), onlyDue: z.enum(["true", "false"]).optional() }),
    req.query
  );
  const data = f.q ? await searchCustomers(f.q) : await listCustomers({ before: f.before, limit: f.limit, onlyDue: f.onlyDue === "true" });
  res.json({ data, next: !f.q && data.length === f.limit ? Number(data[data.length - 1].id) : null });
});

customers.post("/", requirePermission("customers.manage"), async (req, res) => {
  const body = parse(z.object({ name: personName, phone: bdPhone, creditLimit: money.optional() }), req.body);
  res.status(201).json({ data: await createCustomer(body, req) });
});

customers.get("/:id", requirePermission("customers.view"), async (req, res) => {
  res.json({ data: await getCustomer(parse(intId, req.params.id)) });
});

customers.patch("/:id", requirePermission("customers.manage"), async (req, res) => {
  const id = parse(intId, req.params.id);
  await updateCustomer(id, parse(z.object({ name: personName.optional(), creditLimit: money.optional() }), req.body), req);
  res.json({ data: await getCustomer(id) });
});

customers.get("/:id/ledger", requirePermission("customers.view"), async (req, res) => {
  const f = parse(z.object(keyset), req.query);
  const data = await customerLedger(parse(intId, req.params.id), f);
  res.json({ data, next: data.length === f.limit ? data[data.length - 1].id : null });
});

customers.post("/:id/collect", requirePermission("customers.manage"), async (req, res) => {
  const body = parse(
    z.object({ amount: money.refine((v) => v > 0, "Enter an amount"), method: z.string().max(20), reference: z.string().trim().max(60).optional() }),
    req.body
  );
  const id = parse(intId, req.params.id);
  const result = await collectDue(id, body, req);
  res.json({ data: result });
});
