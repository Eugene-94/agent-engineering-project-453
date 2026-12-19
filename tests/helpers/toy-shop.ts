/**
 * Магазин с тем же HTTP-контрактом, что у incident-lab, но без зависимостей: проверка поведения
 * тестируется без сети и без pnpm. Дефекты те же три: поиск, сохранённая корзина, заказ без купона.
 * При старте сервер дописывает в started.jsonl свой pid, каталог данных и окружение.
 */
export const SHOP_SERVER = `import { createServer } from "node:http";
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
const { DATA_DIR, RELEASE, RUN_ID, PORT, HOST } = process.env;
appendFileSync("started.jsonl", JSON.stringify({
  pid: process.pid, dataDir: DATA_DIR, dataFiles: readdirSync(DATA_DIR), env: process.env,
}) + "\\n");
writeFileSync(DATA_DIR + "/shop.db", "orders");
const all = [
  { id: 1, name: "Книга об архитектуре", price: 240005, active: true },
  { id: 2, name: "Блокнот инженера", price: 65000, active: true },
  { id: 3, name: "Кружка разработчика", price: 90000, active: true },
  { id: 4, name: "Старая редакция книги", price: 120000, active: false },
];
const products = all.filter((p) => p.active);
const search = (q) => {
  if (q === null) throw new Error("Missing required search parameter q");
  return products.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
};
const cart = (items) => {
  const lines = items.map((i) => {
    const p = products.find((x) => x.id === i.productId);
    return { productId: p.id, subtotal: p.price * i.quantity };
  });
  return { lines, total: lines.reduce((s, l) => s + l.subtotal, 0) };
};
let orders = 0;
const order = (input) => {
  const { total } = cart(input.items);
  const coupon = input.coupon.trim();
  return { id: ++orders, total: coupon === "WELCOME" ? Math.round(total * 0.9) : total };
};
createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  appendFileSync("requests.jsonl", JSON.stringify({ url: req.url, runId: req.headers["x-run-id"] }) + "\\n");
  const send = (status, body) => { res.writeHead(status); res.end(JSON.stringify(body)); };
  try {
    let raw = "";
    for await (const part of req) raw += part;
    if (url.pathname === "/health") return send(200, { status: "ok", release: RELEASE, runId: RUN_ID });
    if (url.pathname === "/api/products") return send(200, { products });
    if (url.pathname === "/api/search") return send(200, { products: search(url.searchParams.get("q")) });
    if (url.pathname === "/api/cart") {
      const saved = url.searchParams.get("saved") === "1" ? [{ productId: 4, quantity: 1 }] : [];
      return send(200, cart([{ productId: 1, quantity: 1 }, ...saved]));
    }
    if (url.pathname === "/api/orders") return send(201, order(JSON.parse(raw)));
    send(404, {});
  } catch { send(500, { error: "failed" }); }
}).listen(Number(PORT), HOST);
`;

export const BUGGY_API = "export function searchUrl(term) {\n  return `/api/search?query=${encodeURIComponent(term)}`;\n}\n";
export const FIXED_API = BUGGY_API.replace("?query=", "?q=");

export const FIXED_CART_SERVER = SHOP_SERVER.replace(
  "const lines = items.map(",
  "const lines = items.filter((i) => products.some((x) => x.id === i.productId)).map(",
);
export const FIXED_ORDER_SERVER = SHOP_SERVER.replace("input.coupon.trim()", "input.coupon?.trim()");
