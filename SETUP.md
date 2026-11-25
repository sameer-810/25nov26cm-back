# Unified Governance - Backend Setup Guide

## Prerequisites

Before you begin, make sure you have the following installed on your machine:

- **Node.js** (v18 or higher) - [Download](https://nodejs.org/)
- **npm** (comes with Node.js)
- **MongoDB** - Either:
  - [MongoDB Atlas](https://www.mongodb.com/atlas) (cloud - recommended)
  - [MongoDB Community Server](https://www.mongodb.com/try/download/community) (local)

## Step 1: Clone / Copy the Project

Copy the `track-back` folder to your local machine.

```bash
cd track-back
```

## Step 2: Install Dependencies

```bash
npm install
```

## Step 3: Configure Environment Variables

1. Copy the sample environment file:

```bash
cp .env.sample .env
```

2. Open `.env` and update the values:

```
MONGODB_URI=mongodb+srv://your-username:your-password@your-cluster.mongodb.net/unified-governance?retryWrites=true&w=majority
SESSION_SECRET=your-secret-key-at-least-32-characters-long
PORT=5000
FRONTEND_URL=http://localhost:3000
NODE_ENV=development
```

**Important:**
- Replace `MONGODB_URI` with your actual MongoDB connection string
- Generate a strong random string for `SESSION_SECRET` (e.g., use `openssl rand -hex 32`)
- Set `FRONTEND_URL` to match where your frontend will run

## Step 4: Start the Server

### Development mode (with auto-restart on file changes):

```bash
npm run dev
```

### Production mode:

```bash
npm start
```

The server will start on `http://localhost:5000` (or the port specified in `.env`).

## Step 5: Verify the Server is Running

Open your browser or use curl:

```bash
curl http://localhost:5000/api/health
```

You should see:
```json
{"status": "ok", "timestamp": "..."}
```

## Step 6: Database Seeding

On every start the server makes sure one Super Admin exists. No demo organizations or users are created.

| Role | Username | Password |
|------|----------|----------|
| Super Admin | `SEED_SUPERADMIN_USERNAME` (default `superadmin`) | `SEED_SUPERADMIN_PASSWORD` from `.env` |

Create organizations and their admins from the Super Admin's Organizations page.

## Frontend Setup

The frontend (`track-front`) is a React application that runs separately.

1. Navigate to the frontend folder:

```bash
cd ../track-front
```

2. Install dependencies:

```bash
npm install
```

3. Create a `.env` file:

```
VITE_API_URL=http://localhost:5000
```

4. Start the frontend:

```bash
npm run dev
```

The frontend will start on `http://localhost:3000`.

## API Endpoints

### Authentication
- `POST /api/auth/login` - Login
- `GET /api/auth/me` - Get current user
- `PUT /api/auth/change-password` - Change password

### Organizations (SuperAdmin only)
- `GET /api/organizations` - List all organizations
- `GET /api/organizations/:id` - Get organization details
- `POST /api/organizations` - Create organization
- `PUT /api/organizations/:id` - Update organization
- `DELETE /api/organizations/:id` - Deactivate organization

### Users
- `GET /api/users` - List users (filtered by org)
- `GET /api/users/:id` - Get user details
- `POST /api/users` - Create user
- `PUT /api/users/:id` - Update user
- `DELETE /api/users/:id` - Delete user

### Attendance
- `POST /api/attendance/mark` - Mark attendance
- `POST /api/attendance/checkout` - Check out
- `GET /api/attendance/my` - My attendance records
- `GET /api/attendance/today` - Today's record
- `GET /api/attendance/org` - Organization attendance
- `PUT /api/attendance/:id/approve` - Approve/reject attendance
- `GET /api/attendance/stats` - Attendance statistics
- `GET /api/attendance/org-stats` - Organization stats

### Leaves
- `POST /api/leaves` - Request leave
- `GET /api/leaves/my` - My leave requests
- `GET /api/leaves/org` - Organization leave requests
- `PUT /api/leaves/:id/approve` - Approve/reject leave
- `GET /api/leaves/stats` - Leave statistics

### Dashboard
- `GET /api/dashboard/superadmin` - SuperAdmin dashboard data
- `GET /api/dashboard/org` - Organization dashboard data
- `GET /api/dashboard/personal` - Personal dashboard data

### Policy
- `GET /api/policy` - Get attendance policy
- `PUT /api/policy` - Update attendance policy

## Troubleshooting

### MongoDB Connection Failed
- Check if your MongoDB URI is correct in `.env`
- If using MongoDB Atlas, make sure your IP is whitelisted
- Verify your database user credentials

### Port Already in Use
- Change the `PORT` in `.env` to a different port number
- Or kill the process using the port: `lsof -ti:5000 | xargs kill`

### CORS Errors
- Make sure `FRONTEND_URL` in `.env` matches your frontend URL exactly
- Include the protocol (http:// or https://)

## Running the tests

```bash
npm test
```

The suites start the real server against a temporary database on the cluster in
`MONGODB_URI` (the database name is `trackback_test_<time>_<random>`) and drop it
when they finish. Your configured database is never touched. Running them needs
network access to that cluster; no other service is required.

| Suite | Covers |
|---|---|
| `tests/security.test.js` | privilege escalation, tenant isolation, leave and reimbursement authorization, chat rules, personal data, sessions, uploads |
| `tests/features.test.js` | attendance integrity, time zone, location check-in, classes, time tracking, reports, documents, WhatsApp, member codes |
| `tests/mcq.test.js` | frozen paper, time limit, attempts, availability window, publish rules, proctoring, share-link tests |

## Maintenance scripts

```bash
node scripts/report-duplicate-emails.js        # read only
node scripts/migrate-legacy-invoices.js        # dry run; add --apply to copy files
```

See `RELEASE_CHECKLIST.md` for when to run them.
