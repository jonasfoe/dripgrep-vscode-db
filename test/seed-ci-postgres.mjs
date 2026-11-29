import pg from "pg";

const host = process.env.DRIPGREP_TEST_PG_HOST || "127.0.0.1";
const port = Number(process.env.DRIPGREP_TEST_PG_PORT || "5432");
const database = process.env.DRIPGREP_TEST_PG_DB || "chinook";
const user = process.env.DRIPGREP_TEST_PG_USER || "test";
const password = process.env.DRIPGREP_TEST_PG_PASSWORD || "test";

async function connectWithRetry(retries = 20, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const client = new pg.Client({ host, port, user, password, database });
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

const client = await connectWithRetry();
try {
  for (const tbl of [
    "PlaylistTrack",
    "Playlist",
    "InvoiceLine",
    "Invoice",
    "Track",
    "MediaType",
    "Genre",
    "Album",
    "Artist",
    "Customer",
    "Employee",
  ]) {
    await client.query(`DROP TABLE IF EXISTS "${tbl}" CASCADE`);
  }

  await client.query(`
    CREATE TABLE "Artist" (
      "ArtistId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Album" (
      "AlbumId" INTEGER NOT NULL PRIMARY KEY,
      "Title" VARCHAR(160) NOT NULL,
      "ArtistId" INTEGER NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "MediaType" (
      "MediaTypeId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Genre" (
      "GenreId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "Track" (
      "TrackId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(200) NOT NULL,
      "AlbumId" INTEGER,
      "MediaTypeId" INTEGER NOT NULL,
      "GenreId" INTEGER,
      "UnitPrice" NUMERIC(10, 2) NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "Employee" (
      "EmployeeId" INTEGER NOT NULL PRIMARY KEY,
      "LastName" VARCHAR(20) NOT NULL,
      "FirstName" VARCHAR(20) NOT NULL,
      "Title" VARCHAR(30),
      "Email" VARCHAR(60)
    )
  `);
  await client.query(`
    CREATE TABLE "Customer" (
      "CustomerId" INTEGER NOT NULL PRIMARY KEY,
      "FirstName" VARCHAR(40) NOT NULL,
      "LastName" VARCHAR(20) NOT NULL,
      "City" VARCHAR(40),
      "Country" VARCHAR(40),
      "Email" VARCHAR(60) NOT NULL,
      "SupportRepId" INTEGER
    )
  `);
  await client.query(`
    CREATE TABLE "Invoice" (
      "InvoiceId" INTEGER NOT NULL PRIMARY KEY,
      "CustomerId" INTEGER NOT NULL,
      "InvoiceDate" TIMESTAMP NOT NULL,
      "BillingCity" VARCHAR(40),
      "Total" NUMERIC(10, 2) NOT NULL
    )
  `);
  await client.query(
    `CREATE INDEX "IFK_InvoiceCustomerId" ON "Invoice" ("CustomerId")`
  );
  await client.query(`
    CREATE TABLE "InvoiceLine" (
      "InvoiceLineId" INTEGER NOT NULL PRIMARY KEY,
      "InvoiceId" INTEGER NOT NULL,
      "TrackId" INTEGER NOT NULL,
      "UnitPrice" NUMERIC(10, 2) NOT NULL,
      "Quantity" INTEGER NOT NULL
    )
  `);
  await client.query(`
    CREATE TABLE "Playlist" (
      "PlaylistId" INTEGER NOT NULL PRIMARY KEY,
      "Name" VARCHAR(120)
    )
  `);
  await client.query(`
    CREATE TABLE "PlaylistTrack" (
      "PlaylistId" INTEGER NOT NULL,
      "TrackId" INTEGER NOT NULL,
      PRIMARY KEY ("PlaylistId", "TrackId")
    )
  `);

  await client.query(
    `INSERT INTO "Artist" VALUES (74, 'Faith No More'), (1, 'AC/DC')`
  );
  await client.query(
    `INSERT INTO "Album" VALUES (74, 'Album Of The Year', 74), (1, 'For Those About To Rock', 1)`
  );
  await client.query(
    `INSERT INTO "MediaType" VALUES (1, 'MPEG audio file')`
  );
  await client.query(`INSERT INTO "Genre" VALUES (1, 'Rock')`);
  await client.query(
    `INSERT INTO "Track" VALUES (930, 'She Loves Me Not', 74, 1, 1, 0.99), (932, 'Ashes To Ashes', 74, 1, 1, 0.99)`
  );
  await client.query(
    `INSERT INTO "Employee" VALUES (5, 'Johnson', 'Steve', 'Sales Support Agent', 'steve@chinook.example')`
  );

  for (let id = 1; id <= 59; id++) {
    const row =
      id === 36
        ? [id, "Hannah", "Schneider", "Berlin", "Germany", "hannah.schneider@example.com", 5]
        : id === 38
        ? [id, "Niklas", "Schröder", "Berlin", "Germany", "nschroder@example.com", 5]
        : [id, `First${id}`, `Last${id}`, "SampleCity", "SampleCountry", `user${id}@example.com`, 5];
    await client.query(
      `INSERT INTO "Customer" ("CustomerId", "FirstName", "LastName", "City", "Country", "Email", "SupportRepId") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      row
    );
  }

  await client.query(
    `INSERT INTO "Invoice" VALUES (29, 36, '2009-05-05 00:00:00', 'Berlin', 1.98), (30, 36, '2009-06-10 00:00:00', 'Berlin', 3.96), (31, 1, '2009-07-01 00:00:00', 'SampleCity', 5.94)`
  );
  await client.query(
    `INSERT INTO "InvoiceLine" VALUES (1, 29, 930, 0.99, 1), (2, 29, 932, 0.99, 1)`
  );
  await client.query(`INSERT INTO "Playlist" VALUES (1, 'Music')`);
  await client.query(
    `INSERT INTO "PlaylistTrack" VALUES (1, 930), (1, 932)`
  );
  await client.query("ANALYZE");

  console.log(`Seeded 11 Chinook CI Postgres tables (59 customers) in ${database}@${host}:${port}`);
} finally {
  await client.end();
}
