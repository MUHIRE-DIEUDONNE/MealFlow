import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import MySQLStoreFactory from 'express-mysql-session';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { pool } from './db.js';
import { startMobileMoney, getMobileMoneyStatus } from './payments/providers.js';

const app = express();
const PORT = Number(process.env.PORT || 5000);
const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET must be set to a random value of at least 32 characters.');
}
const MySQLStore = MySQLStoreFactory(session);
const sessionStore = new MySQLStore({
  host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'mealflow', createDatabaseTable: true,
  schema: { tableName: process.env.SESSION_TABLE || 'sessions' }
});

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin, credentials: true, methods: ['GET','POST','PATCH','DELETE'], allowedHeaders: ['Content-Type','X-CSRF-Token'] }));
app.use(express.json({ limit: '20kb' }));
app.use(session({
  name: 'mealflow.sid', secret: process.env.SESSION_SECRET, store: sessionStore,
  resave: false, saveUninitialized: false,
  cookie: { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 1000 * 60 * 60 * 8 }
}));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false }));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }));

const asyncRoute = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
const csrfSafe = new Set(['GET','HEAD','OPTIONS']);
app.use((req,res,next) => {
  if (csrfSafe.has(req.method) || req.path === '/api/health') return next();
  const token = req.get('x-csrf-token');
  const expected = Buffer.from(req.session.csrfToken || '');
  const supplied = Buffer.from(token || '');
  if (!expected.length || expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    return res.status(403).json({ message: 'Invalid or missing CSRF token. Refresh and try again.' });
  }
  next();
});
const requireAuth = (req,res,next) => req.session.user ? next() : res.status(401).json({ message: 'Please sign in.' });
const allowRoles = (...roles) => (req,res,next) => roles.includes(req.session.user?.role) ? next() : res.status(403).json({ message: 'You do not have permission.' });
const rid = req => req.session.user.restaurantId;
const userId = req => req.session.user.id;
const audit = async (req, action, type, id=null) => pool.execute(
  'INSERT INTO audit_logs (restaurant_id,user_id,action,entity_type,entity_id) VALUES (?,?,?,?,?)',
  [rid(req), userId(req), action, type, id]
);

app.get('/api/health', (req,res) => res.json({ status: 'ok', service: 'MealFlow API' }));
app.get('/api/auth/csrf', (req,res) => {
  req.session.csrfToken ||= crypto.randomBytes(32).toString('hex');
  res.json({ csrfToken: req.session.csrfToken });
});

app.post('/api/auth/register', asyncRoute(async (req,res) => {
  const data = z.object({
    restaurantName: z.string().trim().min(2).max(140),
    fullName: z.string().trim().min(2).max(140),
    email: z.string().trim().email().max(190).transform(v=>v.toLowerCase()),
    password: z.string().min(10).max(72)
  }).parse(req.body);
  const [existing] = await pool.execute('SELECT id FROM restaurants WHERE email=?', [data.email]);
  if (existing.length) return res.status(409).json({ message: 'An account with this email already exists.' });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [restaurant] = await conn.execute('INSERT INTO restaurants (name,email) VALUES (?,?)', [data.restaurantName,data.email]);
    const hash = await bcrypt.hash(data.password, 12);
    const [user] = await conn.execute('INSERT INTO users (restaurant_id,full_name,email,password_hash,role) VALUES (?,?,?,?,?)', [restaurant.insertId,data.fullName,data.email,hash,'owner']);
    await conn.commit();
    await new Promise((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
    req.session.user = { id:user.insertId, restaurantId:restaurant.insertId, name:data.fullName, email:data.email, role:'owner', restaurantName:data.restaurantName };
    req.session.csrfToken = crypto.randomBytes(32).toString('hex');
    res.status(201).json({ user:req.session.user, csrfToken:req.session.csrfToken });
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));

app.post('/api/auth/login', asyncRoute(async (req,res) => {
  const data = z.object({ email:z.string().email().transform(v=>v.toLowerCase()), password:z.string().min(1).max(72) }).parse(req.body);
  const [rows] = await pool.execute(
    'SELECT u.id,u.restaurant_id,u.full_name,u.email,u.password_hash,u.role,r.name AS restaurant_name FROM users u JOIN restaurants r ON r.id=u.restaurant_id WHERE u.email=? AND u.active=1 LIMIT 1',
    [data.email]
  );
  if (!rows.length || !(await bcrypt.compare(data.password, rows[0].password_hash))) return res.status(401).json({ message:'Email or password is incorrect.' });
  const u = rows[0];
  await new Promise((resolve,reject)=>req.session.regenerate(err=>err?reject(err):resolve()));
  req.session.user = { id:u.id, restaurantId:u.restaurant_id, name:u.full_name, email:u.email, role:u.role, restaurantName:u.restaurant_name };
  req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  res.json({ user:req.session.user, csrfToken:req.session.csrfToken });
}));
app.post('/api/auth/logout', requireAuth, (req,res) => req.session.destroy(err => {
  if (err) return res.status(500).json({ message:'Could not sign out.' });
  res.clearCookie('mealflow.sid', { httpOnly:true, sameSite:'lax', secure:process.env.NODE_ENV==='production' });
  res.json({ message:'Signed out.' });
}));
app.get('/api/auth/me', (req,res) => res.json({ user:req.session.user || null }));

app.use('/api', requireAuth);
app.get('/api/dashboard', asyncRoute(async (req,res) => {
  const r = rid(req);
  const [[customers]] = await pool.execute('SELECT COUNT(*) AS total FROM customers WHERE restaurant_id=?',[r]);
  const [[subs]] = await pool.execute("SELECT COUNT(*) AS total FROM subscriptions WHERE restaurant_id=? AND status='active' AND ends_on>=CURDATE()",[r]);
  const [[meals]] = await pool.execute('SELECT COUNT(*) AS total FROM meal_checkins WHERE restaurant_id=? AND meal_date=CURDATE()',[r]);
  const [[revenue]] = await pool.execute("SELECT COALESCE(SUM(amount),0) AS total FROM payments WHERE restaurant_id=? AND status='paid' AND MONTH(paid_at)=MONTH(CURDATE()) AND YEAR(paid_at)=YEAR(CURDATE())",[r]);
  const [recent] = await pool.execute('SELECT c.full_name,s.status,s.ends_on,p.name AS plan_name FROM subscriptions s JOIN customers c ON c.id=s.customer_id JOIN meal_plans p ON p.id=s.plan_id WHERE s.restaurant_id=? ORDER BY s.created_at DESC LIMIT 6',[r]);
  res.json({ metrics:{ customers:customers.total, activeSubscriptions:subs.total, mealsServed:meals.total, monthlyRevenue:revenue.total }, recent });
}));
app.get('/api/customers', asyncRoute(async (req,res) => {
  const q = String(req.query.q || '').slice(0,80);
  const [rows] = await pool.execute('SELECT id,full_name,email,phone,created_at FROM customers WHERE restaurant_id=? AND full_name LIKE ? ORDER BY created_at DESC LIMIT 100',[rid(req),`%${q}%`]);
  res.json(rows);
}));
app.post('/api/customers', allowRoles('owner','manager','staff'), asyncRoute(async (req,res) => {
  const d = z.object({ fullName:z.string().trim().min(2).max(140), email:z.union([z.string().email().max(190),z.literal('')]).optional(), phone:z.string().max(40).optional(), notes:z.string().max(1000).optional() }).parse(req.body);
  const [r] = await pool.execute('INSERT INTO customers (restaurant_id,full_name,email,phone,notes) VALUES (?,?,?,?,?)',[rid(req),d.fullName,d.email || null,d.phone || null,d.notes || null]);
  await audit(req,'customer.created','customer',r.insertId);
  res.status(201).json({ id:r.insertId, ...d });
}));
app.get('/api/plans', asyncRoute(async (req,res) => {
  const [rows] = await pool.execute('SELECT * FROM meal_plans WHERE restaurant_id=? ORDER BY created_at DESC',[rid(req)]);
  res.json(rows);
}));
app.post('/api/plans', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const d = z.object({ name:z.string().trim().min(2).max(120), description:z.string().max(500).optional(), durationDays:z.number().int().min(1).max(366), price:z.number().positive().max(100000000), mealsPerDay:z.number().int().min(1).max(3).default(1) }).parse(req.body);
  const [r] = await pool.execute('INSERT INTO meal_plans (restaurant_id,name,description,duration_days,price,meals_per_day) VALUES (?,?,?,?,?,?)',[rid(req),d.name,d.description || null,d.durationDays,d.price,d.mealsPerDay]);
  await audit(req,'plan.created','meal_plan',r.insertId);
  res.status(201).json({ id:r.insertId,...d });
}));
app.get('/api/subscriptions', asyncRoute(async (req,res) => {
  const [rows] = await pool.execute('SELECT s.*,c.full_name AS customer_name,p.name AS plan_name,p.price FROM subscriptions s JOIN customers c ON c.id=s.customer_id JOIN meal_plans p ON p.id=s.plan_id WHERE s.restaurant_id=? ORDER BY s.created_at DESC LIMIT 200',[rid(req)]);
  res.json(rows);
}));
app.post('/api/subscriptions', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const d = z.object({ customerId:z.number().int().positive(), planId:z.number().int().positive(), startsOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
  const [plans] = await pool.execute('SELECT duration_days FROM meal_plans WHERE id=? AND restaurant_id=? AND active=1',[d.planId,rid(req)]);
  const [customers] = await pool.execute('SELECT id FROM customers WHERE id=? AND restaurant_id=?',[d.customerId,rid(req)]);
  if (!plans.length || !customers.length) return res.status(400).json({ message:'Choose a valid customer and active plan.' });
  const [r] = await pool.execute("INSERT INTO subscriptions (restaurant_id,customer_id,plan_id,starts_on,ends_on,status) VALUES (?,?,?,?,DATE_ADD(?, INTERVAL ? DAY),'pending')",[rid(req),d.customerId,d.planId,d.startsOn,d.startsOn,plans[0].duration_days]);
  await audit(req,'subscription.created','subscription',r.insertId);
  res.status(201).json({ id:r.insertId,message:'Subscription created as pending. Record and verify payment before activation.' });
}));
app.patch('/api/subscriptions/:id/status', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const status = z.enum(['active','cancelled','expired']).parse(req.body.status);
  const [r] = await pool.execute('UPDATE subscriptions SET status=? WHERE id=? AND restaurant_id=?',[status,req.params.id,rid(req)]);
  if (!r.affectedRows) return res.status(404).json({ message:'Subscription not found.' });
  await audit(req,'subscription.status_changed','subscription',Number(req.params.id));
  res.json({ message:'Subscription status updated.' });
}));
app.get('/api/menus', asyncRoute(async (req,res) => {
  const [rows] = await pool.execute('SELECT * FROM daily_menus WHERE restaurant_id=? AND menu_date>=CURDATE() ORDER BY menu_date,meal_type LIMIT 60',[rid(req)]);
  res.json(rows);
}));
app.post('/api/menus', allowRoles('owner','manager','staff'), asyncRoute(async (req,res) => {
  const d = z.object({ menuDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/), mealType:z.enum(['breakfast','lunch','dinner']), title:z.string().trim().min(2).max(140), description:z.string().max(500).optional() }).parse(req.body);
  const [r] = await pool.execute('INSERT INTO daily_menus (restaurant_id,menu_date,meal_type,title,description) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE title=VALUES(title),description=VALUES(description)',[rid(req),d.menuDate,d.mealType,d.title,d.description || null]);
  await audit(req,'menu.saved','daily_menu',r.insertId || null);
  res.status(201).json({ message:'Menu saved.' });
}));
app.post('/api/checkins', allowRoles('owner','manager','staff'), asyncRoute(async (req,res) => {
  const d = z.object({ subscriptionId:z.number().int().positive(), mealType:z.enum(['breakfast','lunch','dinner']), mealDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
  const [subs] = await pool.execute("SELECT customer_id FROM subscriptions WHERE id=? AND restaurant_id=? AND status='active' AND starts_on<=? AND ends_on>=?",[d.subscriptionId,rid(req),d.mealDate,d.mealDate]);
  if (!subs.length) return res.status(400).json({ message:'This subscription is not active for the selected date.' });
  try {
    const [r] = await pool.execute('INSERT INTO meal_checkins (restaurant_id,subscription_id,customer_id,served_by,meal_date,meal_type) VALUES (?,?,?,?,?,?)',[rid(req),d.subscriptionId,subs[0].customer_id,userId(req),d.mealDate,d.mealType]);
    await audit(req,'meal.checked_in','meal_checkin',r.insertId);
    res.status(201).json({ message:'Meal check-in recorded.' });
  } catch (e) { if (e.code==='ER_DUP_ENTRY') return res.status(409).json({ message:'This meal has already been checked in.' }); throw e; }
}));
app.get('/api/payments', asyncRoute(async (req,res) => {
  const [rows] = await pool.execute('SELECT p.*,c.full_name AS customer_name FROM payments p JOIN subscriptions s ON s.id=p.subscription_id JOIN customers c ON c.id=s.customer_id WHERE p.restaurant_id=? ORDER BY p.created_at DESC LIMIT 100',[rid(req)]);
  res.json(rows);
}));
app.post('/api/payments', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const d = z.object({ subscriptionId:z.number().int().positive(), amount:z.number().positive().max(100000000), method:z.enum(['cash','bank_transfer','mtn_momo','airtel_money']), reference:z.string().max(120).optional() }).parse(req.body);
  const [subs] = await pool.execute('SELECT id FROM subscriptions WHERE id=? AND restaurant_id=?',[d.subscriptionId,rid(req)]);
  if (!subs.length) return res.status(404).json({ message:'Subscription not found.' });
  const [r] = await pool.execute("INSERT INTO payments (restaurant_id,subscription_id,amount,method,reference,status) VALUES (?,?,?,?,?,'pending')",[rid(req),d.subscriptionId,d.amount,d.method,d.reference || null]);
  await audit(req,'payment.recorded_pending','payment',r.insertId);
  res.status(201).json({ id:r.insertId,message:'Payment recorded as pending. Verify receipt/provider confirmation before marking paid.' });
}));

app.post('/api/payments/mobile-money', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const d = z.object({
    subscriptionId:z.number().int().positive(),
    amount:z.number().positive().max(100000000),
    method:z.enum(['mtn_momo','airtel_money']),
    phone:z.string().trim().min(9).max(20)
  }).parse(req.body);
  const [rows] = await pool.execute(
    "SELECT s.id,s.status,p.price FROM subscriptions s JOIN meal_plans p ON p.id=s.plan_id WHERE s.id=? AND s.restaurant_id=?",
    [d.subscriptionId,rid(req)]
  );
  if (!rows.length) return res.status(404).json({message:'Subscription not found.'});
  if (!['pending','active'].includes(rows[0].status)) return res.status(400).json({message:'Only pending or active subscriptions can receive payments.'});
  const [paidRows] = await pool.execute("SELECT COALESCE(SUM(amount),0) AS paid FROM payments WHERE subscription_id=? AND restaurant_id=? AND status='paid'",[d.subscriptionId,rid(req)]);
  const remaining = Math.max(0,Number(rows[0].price)-Number(paidRows[0].paid));
  if (d.amount > remaining || remaining <= 0) return res.status(400).json({message:'Payment amount cannot exceed the remaining subscription balance.'});
  const reference = `MF-${rid(req)}-${crypto.randomUUID()}`;
  const [created] = await pool.execute(
    "INSERT INTO payments (restaurant_id,subscription_id,amount,method,status,reference,payer_phone,provider_status) VALUES (?,?,?,?, 'pending',?,?, 'CREATED')",
    [rid(req),d.subscriptionId,d.amount,d.method,reference,d.phone]
  );
  try {
    const started = await startMobileMoney(d.method,{amount:d.amount,phone:d.phone,reference});
    await pool.execute("UPDATE payments SET provider_reference=?,provider_status=? WHERE id=? AND restaurant_id=?",[started.providerReference,started.providerStatus,created.insertId,rid(req)]);
    await audit(req,'payment.mobile_money_initiated','payment',created.insertId);
    res.status(202).json({id:created.insertId,reference,providerReference:started.providerReference,status:'pending',message:started.message});
  } catch (error) {
    await pool.execute("UPDATE payments SET status='failed',provider_status='INITIATION_FAILED' WHERE id=? AND restaurant_id=?",[created.insertId,rid(req)]);
    throw error;
  }
}));
app.post('/api/payments/:id/check-status', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const [rows] = await pool.execute(
    "SELECT id,subscription_id,method,status,provider_reference,amount FROM payments WHERE id=? AND restaurant_id=?",
    [req.params.id,rid(req)]
  );
  if (!rows.length) return res.status(404).json({message:'Payment not found.'});
  const payment = rows[0];
  if (!['mtn_momo','airtel_money'].includes(payment.method) || !payment.provider_reference) return res.status(400).json({message:'This payment has no mobile-money provider reference.'});
  if (payment.status==='paid') return res.json({status:'paid',message:'Payment is already confirmed.'});
  if (payment.status!=='pending') return res.status(400).json({message:'Only pending payments can be checked.'});
  const result = await getMobileMoneyStatus(payment.method,payment.provider_reference);
  const providerStatus = String(result.status || 'PENDING').toUpperCase();
  if (providerStatus==='SUCCESSFUL' || providerStatus==='SUCCESS') {
    const conn=await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [locked]=await conn.execute("SELECT id,subscription_id,status FROM payments WHERE id=? AND restaurant_id=? FOR UPDATE",[payment.id,rid(req)]);
      if (locked.length && locked[0].status==='pending') {
        await conn.execute("UPDATE payments SET status='paid',paid_at=NOW(),provider_status=?,provider_response=? WHERE id=? AND restaurant_id=?",
          [providerStatus,JSON.stringify(result.raw),payment.id,rid(req)]);
        const [[totals]]=await conn.execute(
          "SELECT COALESCE(SUM(pay.amount),0) AS paid_total,plan.price AS plan_price FROM payments pay JOIN subscriptions sub ON sub.id=pay.subscription_id JOIN meal_plans plan ON plan.id=sub.plan_id WHERE pay.subscription_id=? AND pay.status='paid' GROUP BY plan.price",
          [payment.subscription_id]);
        if (totals && Number(totals.paid_total)>=Number(totals.plan_price)) {
          await conn.execute("UPDATE subscriptions SET status='active' WHERE id=? AND restaurant_id=? AND status='pending'",[payment.subscription_id,rid(req)]);
        }
      }
      await conn.commit();
    } catch(e) { await conn.rollback(); throw e; } finally { conn.release(); }
    await audit(req,'payment.provider_confirmed','payment',payment.id);
    return res.json({status:'paid',providerStatus,message:'Provider confirmed the payment.'});
  }
  if (providerStatus==='FAILED' || providerStatus==='REJECTED') {
    await pool.execute("UPDATE payments SET status='failed',provider_status=?,provider_response=? WHERE id=? AND restaurant_id=? AND status='pending'",
      [providerStatus,JSON.stringify(result.raw),payment.id,rid(req)]);
  } else {
    await pool.execute("UPDATE payments SET provider_status=?,provider_response=? WHERE id=? AND restaurant_id=?",
      [providerStatus,JSON.stringify(result.raw),payment.id,rid(req)]);
  }
  res.json({status:providerStatus.toLowerCase(),providerStatus,message:providerStatus==='PENDING'?'Payment is still waiting for customer approval.':'Provider status updated.'});
}));

app.patch('/api/payments/:id/mark-paid', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [payments] = await conn.execute("SELECT id,subscription_id,method FROM payments WHERE id=? AND restaurant_id=? AND status='pending' FOR UPDATE",[req.params.id,rid(req)]);
    if (!payments.length) { await conn.rollback(); return res.status(404).json({ message:'Pending payment not found.' }); }
    if (['mtn_momo','airtel_money'].includes(payments[0].method)) { await conn.rollback(); return res.status(400).json({message:'Mobile-money payments must be confirmed by checking the provider status, not manually.'}); }
    await conn.execute("UPDATE payments SET status='paid',paid_at=NOW() WHERE id=?",[req.params.id]);
    const [[totals]] = await conn.execute(
      "SELECT COALESCE(SUM(pay.amount),0) AS paid_total, plan.price AS plan_price FROM payments pay JOIN subscriptions sub ON sub.id=pay.subscription_id JOIN meal_plans plan ON plan.id=sub.plan_id WHERE pay.subscription_id=? AND pay.status='paid' GROUP BY plan.price",
      [payments[0].subscription_id]
    );
    let subscriptionActivated = false;
    if (totals && Number(totals.paid_total) >= Number(totals.plan_price)) {
      const [activation] = await conn.execute("UPDATE subscriptions SET status='active' WHERE id=? AND restaurant_id=? AND status='pending'",[payments[0].subscription_id,rid(req)]);
      subscriptionActivated = activation.affectedRows > 0;
    }
    await conn.commit();
    await audit(req,'payment.marked_paid','payment',Number(req.params.id));
    res.json({ message: subscriptionActivated ? 'Payment marked paid. The subscription is now active.' : 'Payment marked paid. The subscription remains pending until its full plan price is received.' });
  } catch(e) { await conn.rollback(); throw e; } finally { conn.release(); }
}));


// Phase 2: staff, customer history, operational alerts, invoices and reporting.
app.get('/api/staff', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const [rows] = await pool.execute(
    "SELECT id,full_name,email,role,active,created_at FROM users WHERE restaurant_id=? ORDER BY created_at DESC",
    [rid(req)]
  );
  res.json(rows);
}));
app.post('/api/staff', allowRoles('owner'), asyncRoute(async (req,res) => {
  const d = z.object({
    fullName:z.string().trim().min(2).max(140),
    email:z.string().trim().email().max(190).transform(v=>v.toLowerCase()),
    password:z.string().min(10).max(72),
    role:z.enum(['manager','staff'])
  }).parse(req.body);
  const hash = await bcrypt.hash(d.password,12);
  const [r] = await pool.execute(
    "INSERT INTO users (restaurant_id,full_name,email,password_hash,role) VALUES (?,?,?,?,?)",
    [rid(req),d.fullName,d.email,hash,d.role]
  );
  await audit(req,'staff.created','user',r.insertId);
  res.status(201).json({id:r.insertId,fullName:d.fullName,email:d.email,role:d.role});
}));
app.patch('/api/staff/:id', allowRoles('owner'), asyncRoute(async (req,res) => {
  const d = z.object({role:z.enum(['manager','staff']).optional(),active:z.boolean().optional()})
    .refine(v=>Object.keys(v).length>0).parse(req.body);
  const [target] = await pool.execute(
    "SELECT id,role FROM users WHERE id=? AND restaurant_id=?",
    [req.params.id,rid(req)]
  );
  if (!target.length || target[0].role==='owner') return res.status(404).json({message:'Staff account not found.'});
  if (d.role) await pool.execute("UPDATE users SET role=? WHERE id=? AND restaurant_id=?",[d.role,req.params.id,rid(req)]);
  if (d.active !== undefined) await pool.execute("UPDATE users SET active=? WHERE id=? AND restaurant_id=?",[d.active,req.params.id,rid(req)]);
  await audit(req,'staff.updated','user',Number(req.params.id));
  res.json({message:'Staff account updated.'});
}));
app.get('/api/customers/:id/history', asyncRoute(async (req,res) => {
  const [customers] = await pool.execute(
    "SELECT id,full_name,email,phone,created_at FROM customers WHERE id=? AND restaurant_id=?",
    [req.params.id,rid(req)]
  );
  if (!customers.length) return res.status(404).json({message:'Customer not found.'});
  const [subscriptions] = await pool.execute(
    "SELECT s.id,s.starts_on,s.ends_on,s.status,p.name AS plan_name,p.price FROM subscriptions s JOIN meal_plans p ON p.id=s.plan_id WHERE s.customer_id=? AND s.restaurant_id=? ORDER BY s.created_at DESC",
    [req.params.id,rid(req)]
  );
  const [payments] = await pool.execute(
    "SELECT p.id,p.amount,p.currency,p.method,p.status,p.reference,p.paid_at,p.created_at FROM payments p JOIN subscriptions s ON s.id=p.subscription_id WHERE s.customer_id=? AND p.restaurant_id=? ORDER BY p.created_at DESC",
    [req.params.id,rid(req)]
  );
  const [checkins] = await pool.execute(
    "SELECT meal_date,meal_type,created_at FROM meal_checkins WHERE customer_id=? AND restaurant_id=? ORDER BY meal_date DESC LIMIT 100",
    [req.params.id,rid(req)]
  );
  res.json({customer:customers[0],subscriptions,payments,checkins});
}));
app.get('/api/alerts', asyncRoute(async (req,res) => {
  const [expiring] = await pool.execute(
    "SELECT s.id,s.ends_on,c.full_name AS customer_name,p.name AS plan_name,DATEDIFF(s.ends_on,CURDATE()) AS days_left FROM subscriptions s JOIN customers c ON c.id=s.customer_id JOIN meal_plans p ON p.id=s.plan_id WHERE s.restaurant_id=? AND s.status='active' AND s.ends_on BETWEEN CURDATE() AND DATE_ADD(CURDATE(),INTERVAL 7 DAY) ORDER BY s.ends_on",
    [rid(req)]
  );
  const [overdue] = await pool.execute(
    "SELECT p.id,p.amount,p.created_at,c.full_name AS customer_name FROM payments p JOIN subscriptions s ON s.id=p.subscription_id JOIN customers c ON c.id=s.customer_id WHERE p.restaurant_id=? AND p.status='pending' AND p.created_at < DATE_SUB(NOW(),INTERVAL 24 HOUR) ORDER BY p.created_at",
    [rid(req)]
  );
  const [expired] = await pool.execute(
    "SELECT s.id,c.full_name AS customer_name,p.name AS plan_name,s.ends_on FROM subscriptions s JOIN customers c ON c.id=s.customer_id JOIN meal_plans p ON p.id=s.plan_id WHERE s.restaurant_id=? AND s.status='active' AND s.ends_on<CURDATE() ORDER BY s.ends_on DESC LIMIT 100",
    [rid(req)]
  );
  res.json({expiring,overduePayments:overdue,expired});
}));
app.get('/api/invoices/:paymentId', asyncRoute(async (req,res) => {
  const [rows] = await pool.execute(
    "SELECT pay.id AS payment_id,pay.amount,pay.currency,pay.method,pay.status,pay.reference,pay.paid_at,pay.created_at,r.name AS restaurant_name,r.email AS restaurant_email,r.phone AS restaurant_phone,c.full_name AS customer_name,c.email AS customer_email,s.id AS subscription_id,s.starts_on,s.ends_on,plan.name AS plan_name FROM payments pay JOIN restaurants r ON r.id=pay.restaurant_id JOIN subscriptions s ON s.id=pay.subscription_id JOIN customers c ON c.id=s.customer_id JOIN meal_plans plan ON plan.id=s.plan_id WHERE pay.id=? AND pay.restaurant_id=?",
    [req.params.paymentId,rid(req)]
  );
  if (!rows.length) return res.status(404).json({message:'Invoice record not found.'});
  res.json(rows[0]);
}));
app.get('/api/reports/summary', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const [monthly] = await pool.execute(
    "SELECT DATE_FORMAT(paid_at,'%Y-%m') AS month,COALESCE(SUM(amount),0) AS revenue,COUNT(*) AS payments FROM payments WHERE restaurant_id=? AND status='paid' AND paid_at>=DATE_SUB(CURDATE(),INTERVAL 6 MONTH) GROUP BY DATE_FORMAT(paid_at,'%Y-%m') ORDER BY month",
    [rid(req)]
  );
  const [methods] = await pool.execute(
    "SELECT method,COALESCE(SUM(amount),0) AS total,COUNT(*) AS count FROM payments WHERE restaurant_id=? AND status='paid' AND paid_at>=DATE_SUB(CURDATE(),INTERVAL 30 DAY) GROUP BY method",
    [rid(req)]
  );
  const [[summary]] = await pool.execute(
    "SELECT (SELECT COUNT(*) FROM customers WHERE restaurant_id=?) AS customers,(SELECT COUNT(*) FROM subscriptions WHERE restaurant_id=? AND status='active' AND ends_on>=CURDATE()) AS active_subscriptions,(SELECT COUNT(*) FROM meal_checkins WHERE restaurant_id=? AND meal_date>=DATE_SUB(CURDATE(),INTERVAL 30 DAY)) AS meals_last_30_days,(SELECT COALESCE(SUM(amount),0) FROM payments WHERE restaurant_id=? AND status='paid' AND paid_at>=DATE_SUB(CURDATE(),INTERVAL 30 DAY)) AS revenue_last_30_days",
    [rid(req),rid(req),rid(req),rid(req)]
  );
  res.json({summary,monthly,methods});
}));
app.post('/api/subscriptions/:id/renew', allowRoles('owner','manager'), asyncRoute(async (req,res) => {
  const d=z.object({startsOn:z.string().regex(/^\d{4}-\d{2}-\d{2}$/)}).parse(req.body);
  const [rows]=await pool.execute(
    "SELECT s.customer_id,s.plan_id,p.duration_days FROM subscriptions s JOIN meal_plans p ON p.id=s.plan_id WHERE s.id=? AND s.restaurant_id=?",
    [req.params.id,rid(req)]
  );
  if(!rows.length) return res.status(404).json({message:'Subscription not found.'});
  const old=rows[0];
  const [created]=await pool.execute(
    "INSERT INTO subscriptions (restaurant_id,customer_id,plan_id,starts_on,ends_on,status) VALUES (?,?,?,?,DATE_ADD(?,INTERVAL ? DAY),'pending')",
    [rid(req),old.customer_id,old.plan_id,d.startsOn,d.startsOn,old.duration_days]
  );
  await audit(req,'subscription.renewal_created','subscription',created.insertId);
  res.status(201).json({id:created.insertId,message:'Renewal created as pending. Record and verify payment.'});
}));

app.use((err,req,res,next) => {
  if (err instanceof z.ZodError) return res.status(400).json({ message:'Please check the submitted information.', errors:err.issues.map(i=>({ path:i.path.join('.'), message:i.message })) });
  if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ message:'This record already exists.' });
  console.error('API error:', err.message);
  res.status(500).json({ message:'An unexpected server error occurred.' });
});
app.listen(PORT, () => console.log(`MealFlow API listening on http://localhost:${PORT}`));
