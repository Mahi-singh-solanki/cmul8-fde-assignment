
import { createClient } from '@libsql/client';

if (!process.env.TURSO_DATABASE_URL) {
  throw new Error('TURSO_DATABASE_URL is missing.');
}

if (!process.env.TURSO_AUTH_TOKEN) {
  throw new Error('TURSO_AUTH_TOKEN is missing.');
}

const db = createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN
});

//database initialization and migration

async function initializeDatabase() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      owner TEXT,
      room TEXT NOT NULL DEFAULT 'Unknown',
      status TEXT NOT NULL DEFAULT 'open',
      resolution_note TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      resolved_at TEXT
    )
  `);

  const columnResult = await db.execute(
    'PRAGMA table_info(tickets)'
  );

  const columns = columnResult.rows.map(
    column => column.name
  );

  if (!columns.includes('room')) {
    await db.execute(`
      ALTER TABLE tickets
      ADD COLUMN room TEXT NOT NULL DEFAULT 'Unknown'
    `);
  }

  if (!columns.includes('status')) {
    await db.execute(`
      ALTER TABLE tickets
      ADD COLUMN status TEXT NOT NULL DEFAULT 'open'
    `);
  }

  if (!columns.includes('resolution_note')) {
    await db.execute(`
      ALTER TABLE tickets
      ADD COLUMN resolution_note TEXT
    `);
  }

  if (!columns.includes('created_at')) {
    await db.execute(`
      ALTER TABLE tickets
      ADD COLUMN created_at TEXT
    `);

    await db.execute(`
      UPDATE tickets
      SET created_at = CURRENT_TIMESTAMP
      WHERE created_at IS NULL
    `);
  }

  if (!columns.includes('resolved_at')) {
    await db.execute(`
      ALTER TABLE tickets
      ADD COLUMN resolved_at TEXT
    `);
  }

  // Preserve the original starter ticket ownership.
  await db.execute(`
    UPDATE tickets
    SET status = CASE
      WHEN owner IS NOT NULL AND TRIM(owner) <> ''
      THEN 'in_progress'
      ELSE 'open'
    END
    WHERE status IS NULL
       OR status = ''
       OR (
         status = 'open'
         AND owner IS NOT NULL
         AND TRIM(owner) <> ''
       )
  `);

  // Insert starter records without overwriting existing tickets.
  await db.execute(`
    INSERT OR IGNORE INTO tickets
      (id, title, owner, room, status)
    VALUES
      (1, 'Printer offline', NULL, 'Unknown', 'open'),
      (2, 'Projector flickers', 'Mira', 'Unknown', 'in_progress'),
      (3, 'Printer offline', NULL, 'Unknown', 'open'),
      (4, 'Wi-Fi drops in Room 6', NULL, 'Room 6', 'open')
  `);
}

// Initialize once per serverless function instance.
const databaseReady = initializeDatabase();



class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });

  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  // Vercel may provide an already parsed body.
  if (req.body !== undefined) {
    if (
      typeof req.body === 'object' &&
      req.body !== null &&
      !Array.isArray(req.body)
    ) {
      return req.body;
    }

    if (typeof req.body === 'string') {
      try {
        return JSON.parse(req.body || '{}');
      } catch {
        throw new HttpError(
          400,
          'Request body must contain valid JSON.'
        );
      }
    }
  }

  // Local Node.js server: read the request stream.
  let body = '';

  req.setEncoding('utf8');

  for await (const chunk of req) {
    body += chunk;

    if (body.length > 16384) {
      throw new HttpError(
        413,
        'Request body is too large.'
      );
    }
  }

  try {
    return JSON.parse(body || '{}');
  } catch {
    throw new HttpError(
      400,
      'Request body must contain valid JSON.'
    );
  }
}

function requiredText(value, fieldName, maxLength = 200) {
  if (
    typeof value !== 'string' ||
    value.trim() === ''
  ) {
    throw new HttpError(
      400,
      `${fieldName} is required.`
    );
  }

  const trimmed = value.trim();

  if (trimmed.length > maxLength) {
    throw new HttpError(
      400,
      `${fieldName} must be ${maxLength} characters or fewer.`
    );
  }

  return trimmed;
}

function requiredTicketId(value) {
  const id = Number(value);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(
      400,
      'A valid ticket ID is required.'
    );
  }

  return id;
}

async function getTicket(id) {
  const result = await db.execute({
    sql: 'SELECT * FROM tickets WHERE id = ?',
    args: [id]
  });

  return result.rows[0] || null;
}


export default async function handler(req, res) {
  try {
    await databaseReady;

    const url = new URL(
      req.url,
      `https://${req.headers.host || 'localhost'}`
    );

    // Supports both local paths and Vercel rewrites.
    const route =
      url.searchParams.get('route') ||
      url.pathname.replace(/^\/+|\/+$/g, '');

    // GET /tickets
    if (req.method === 'GET' && route === 'tickets') {
      const result = await db.execute(`
        SELECT
          id,
          title,
          room,
          owner,
          status,
          resolution_note,
          created_at,
          resolved_at
        FROM tickets
        ORDER BY id DESC
      `);

      return sendJson(res, 200, {
        tickets: result.rows
      });
    }

    // POST /tickets
    if (req.method === 'POST' && route === 'tickets') {
      const input = await readJsonBody(req);

      const title = requiredText(
        input.title,
        'Problem title',
        200
      );

      const room = requiredText(
        input.room,
        'Room',
        80
      );

      const result = await db.execute({
        sql: `
          INSERT INTO tickets (title, room, status)
          VALUES (?, ?, 'open')
        `,
        args: [title, room]
      });

      const ticket = await getTicket(
        Number(result.lastInsertRowid)
      );

      return sendJson(res, 201, {
        success: true,
        message: 'Ticket created successfully.',
        ticket
      });
    }

    // POST /claim
    if (req.method === 'POST' && route === 'claim') {
      const input = await readJsonBody(req);

      const ticketId = requiredTicketId(
        input.ticketId
      );

      const name = requiredText(
        input.name,
        'Volunteer name',
        80
      );

      // Atomic conditional update.
      // Only one volunteer can claim an open ticket.
      const result = await db.execute({
        sql: `
          UPDATE tickets
          SET owner = ?, status = 'in_progress'
          WHERE id = ?
            AND status = 'open'
            AND owner IS NULL
        `,
        args: [name, ticketId]
      });

      if (Number(result.rowsAffected) === 0) {
        const ticket = await getTicket(ticketId);

        if (!ticket) {
          throw new HttpError(404, 'Ticket not found.');
        }

        throw new HttpError(
          409,
          'This ticket is no longer open. It may already have been claimed.'
        );
      }

      return sendJson(res, 200, {
        success: true,
        message: 'Ticket claimed successfully.',
        ticket: await getTicket(ticketId)
      });
    }

    // POST /resolve
    if (req.method === 'POST' && route === 'resolve') {
      const input = await readJsonBody(req);

      const ticketId = requiredTicketId(
        input.ticketId
      );

      const resolutionNote = requiredText(
        input.resolutionNote,
        'Resolution note',
        1000
      );

      const result = await db.execute({
        sql: `
          UPDATE tickets
          SET
            status = 'resolved',
            resolution_note = ?,
            resolved_at = CURRENT_TIMESTAMP
          WHERE id = ?
            AND status = 'in_progress'
        `,
        args: [resolutionNote, ticketId]
      });

      if (Number(result.rowsAffected) === 0) {
        const ticket = await getTicket(ticketId);

        if (!ticket) {
          throw new HttpError(404, 'Ticket not found.');
        }

        throw new HttpError(
          409,
          'Only an in-progress ticket can be resolved. It may already be resolved.'
        );
      }

      return sendJson(res, 200, {
        success: true,
        message: 'Ticket resolved successfully.',
        ticket: await getTicket(ticketId)
      });
    }

    return sendJson(res, 404, {
      error: 'Route not found.'
    });

  } catch (error) {
    console.error('API error:', error);

    if (error instanceof HttpError) {
      return sendJson(res, error.status, {
        error: error.message
      });
    }

    return sendJson(res, 500, {
      error: 'An unexpected server error occurred.'
    });
  }
}
