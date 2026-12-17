-- Made-up shop data for the README screenshots (scripts/screenshots/record.sh).
-- Orders cover the three months before the current one, so "last month" in
-- the AI demo always has data. setseed makes the values the same every run.
SET timezone TO 'Asia/Shanghai';
DROP SCHEMA IF EXISTS shop CASCADE;
CREATE SCHEMA shop;
COMMENT ON SCHEMA shop IS '演示商城';

CREATE TABLE shop.customers (
  id bigint PRIMARY KEY,
  name text NOT NULL,
  email text,
  phone text,
  note text,
  created_at timestamptz NOT NULL
);
COMMENT ON TABLE shop.customers IS '客户';
COMMENT ON COLUMN shop.customers.id IS '客户编号';
COMMENT ON COLUMN shop.customers.name IS '姓名';
COMMENT ON COLUMN shop.customers.email IS '邮箱';
COMMENT ON COLUMN shop.customers.phone IS '手机号';
COMMENT ON COLUMN shop.customers.note IS '备注';
COMMENT ON COLUMN shop.customers.created_at IS '注册时间';

CREATE TABLE shop.products (
  id int PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL,
  price numeric(12,2) NOT NULL,
  stock int NOT NULL,
  note text
);
COMMENT ON TABLE shop.products IS '商品';
COMMENT ON COLUMN shop.products.price IS '单价（元）';
COMMENT ON COLUMN shop.products.stock IS '库存';
COMMENT ON COLUMN shop.products.note IS '备注';

CREATE TABLE shop.orders (
  id bigint PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES shop.customers(id),
  status text NOT NULL,
  total numeric(18,4) NOT NULL,
  created_at timestamptz NOT NULL,
  paid_at timestamptz
);
COMMENT ON TABLE shop.orders IS '订单';
COMMENT ON COLUMN shop.orders.customer_id IS '下单客户';
COMMENT ON COLUMN shop.orders.status IS '订单状态：pending 待支付，paid 已支付，refunded 已退款';
COMMENT ON COLUMN shop.orders.total IS '订单金额（元）';
COMMENT ON COLUMN shop.orders.created_at IS '下单时间';
COMMENT ON COLUMN shop.orders.paid_at IS '支付时间，未支付为空';
CREATE INDEX orders_customer_created ON shop.orders (customer_id, created_at);

CREATE TABLE shop.order_items (
  order_id bigint NOT NULL REFERENCES shop.orders(id),
  product_id int NOT NULL REFERENCES shop.products(id),
  quantity int NOT NULL,
  unit_price numeric(12,2) NOT NULL,
  PRIMARY KEY (order_id, product_id)
);
COMMENT ON TABLE shop.order_items IS '订单明细';

CREATE VIEW shop.daily_sales AS
  SELECT date_trunc('day', paid_at) AS day, count(*) AS orders, sum(total) AS amount
  FROM shop.orders WHERE status = 'paid' GROUP BY 1;
COMMENT ON VIEW shop.daily_sales IS '每日销售额';

SELECT setseed(0.42);

INSERT INTO shop.customers
SELECT 9007199254740993 + i,
       (ARRAY['张三','李四','王五','赵六','孙七','周八','吴九','郑十','钱多多','陈小明','林晓','黄一','何二','高三','罗四','梁五'])[i],
       CASE WHEN i % 5 = 0 THEN NULL ELSE 'user' || i || '@example.com' END,
       CASE WHEN i % 3 = 0 THEN NULL ELSE '138-0000-' || lpad(i::text, 4, '0') END,
       CASE WHEN i % 4 = 0 THEN '' WHEN i % 4 = 1 THEN NULL WHEN i = 2 THEN '老客户，优先发货' ELSE NULL END,
       timestamptz '2025-06-01 10:00+08' + (i * 13) * interval '1 day'
FROM generate_series(1, 16) AS i;

INSERT INTO shop.products VALUES
  (1, '机械键盘', '外设', 499.00, 120, NULL), (2, '无线鼠标', '外设', 129.00, 300, '双十一套装'),
  (3, '27 寸显示器', '显示', 1899.00, 45, NULL), (4, 'USB-C 扩展坞', '配件', 359.00, 80, ''),
  (5, '降噪耳机', '音频', 1299.00, 60, '限购 2 件'), (6, '笔记本支架', '配件', 159.00, 200, NULL),
  (7, 'VGA 转接头', '配件', 39.00, 3, '停产，清完库存下架');

INSERT INTO shop.orders
SELECT id, customer_id, status, total, created,
       CASE WHEN status = 'pending' THEN NULL ELSE created + (3 + r * 20) * interval '1 minute' END
FROM (
  SELECT 9007199254800000 + i AS id,
         9007199254740993 + 1 + floor(random() * 16)::int AS customer_id,
         CASE WHEN r < 0.10 THEN 'pending' WHEN r < 0.15 THEN 'refunded' ELSE 'paid' END AS status,
         round((50 + random() * 6000)::numeric, 4) AS total,
         date_trunc('month', now()) - interval '3 months' + interval '9 hours' + random() * interval '88 days' AS created,
         r
  FROM (SELECT i, random() AS r FROM generate_series(1, 320) AS i) g
) x;

-- One large company order: precision beyond float64.
UPDATE shop.orders SET total = 12345678901234.5678 WHERE id = 9007199254800007;

INSERT INTO shop.order_items
SELECT o.id, p.id, 1 + floor(random() * 3)::int, p.price
FROM shop.orders o CROSS JOIN LATERAL (SELECT id, price FROM shop.products p WHERE p.id IN (1 + (o.id % 6), 1 + ((o.id / 7) % 6)) ) p;

-- Keep the huge order out of last month, and show times in UTC+8.
UPDATE shop.orders
SET created_at = date_trunc('month', now()) - interval '3 months' + interval '17 days 10:12',
    paid_at = date_trunc('month', now()) - interval '3 months' + interval '17 days 10:19:30'
WHERE id = 9007199254800007;
ALTER DATABASE demo SET timezone TO 'Asia/Shanghai';
