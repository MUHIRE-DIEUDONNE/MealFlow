# MealFlow

MealFlow is a restaurant subscription management platform built with React, Express, Node.js and MySQL. The initial release provides a secure, tenant-scoped foundation for restaurant operations.

## Features
- Restaurant owner registration and sign-in
- Session authentication with bcrypt password hashing and CSRF protection
- Role-aware API foundation (owner, manager, staff)
- Dashboard metrics, customers, meal plans, subscriptions, menus and meal check-ins
- RWF-ready payment records (manual payment methods initially)
- Staff accounts with owner-controlled roles and activation/deactivation
- Customer history covering subscriptions, payments and meal check-ins
- Renewal workflow that creates a new pending subscription
- In-app alerts for upcoming expiries, expired plans and overdue pending payments
- Payment receipt/invoice view with browser printing
- Revenue, customer, subscription and payment-method reports
- MySQL schema with foreign keys, indexes and tenant ownership

## Requirements
- Node.js 20+
- MySQL 8+
- npm

## Setup
1. Create a MySQL database (or let the SQL script create it): run `backend/database/schema.sql`.
2. Copy `backend/.env.example` to `backend/.env` and set database credentials plus a long random SESSION_SECRET.
3. In `backend`: `npm install`, then `npm run dev`.
4. In `frontend`: `npm install`, then `npm run dev`.
5. Open http://localhost:5173 and create your restaurant owner account.

The API runs at http://localhost:5000. Configure `CLIENT_ORIGIN` to the exact frontend origin.

## Security notes
- Passwords are hashed with bcrypt; they are never stored in plain text.
- Sessions use a MySQL-backed store, HttpOnly cookies and a server-side session secret.
- State-changing API requests require a CSRF token in the `x-csrf-token` header.
- SQL uses parameterized queries and business records are scoped to the signed-in restaurant.
- Helmet, strict CORS, request limits and rate limits are enabled.
- Do not use default/example secrets in production. Deploy behind HTTPS, set `NODE_ENV=production`, back up the database, and configure trusted payment-provider webhook signature verification before accepting online payments.

## Payment integration
The first version records cash, bank transfer, MTN Mobile Money and Airtel Money payments as pending/paid manual records. The invoice screen is a printable record of the payment row, not a tax-certified e-invoice. It does not verify mobile-money transactions automatically. Add provider APIs and signed webhook verification before marking online payments paid automatically.

## Phase 2 notes
- Alerts are calculated when the Alerts page is opened; email, SMS and push delivery are not configured.
- Staff passwords are created by the owner and must be shared securely. A self-service password reset/change workflow remains to be added.
- Reports summarize data already recorded in MealFlow; they are not accounting or tax statements.
- Customer history and renewal actions are available in the application.

## Current scope
This is the secure MVP foundation, not a finished audited payment product. Run tests, review access policies, and conduct a security review before production use.
