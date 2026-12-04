import mysql from "mysql2/promise";

const host = process.env.DRIPGREP_TEST_MYSQL_HOST || "127.0.0.1";
const port = Number(process.env.DRIPGREP_TEST_MYSQL_PORT || "3306");
const database = process.env.DRIPGREP_TEST_MYSQL_DB || "chinook";
const user = process.env.DRIPGREP_TEST_MYSQL_USER || "test";
const password = process.env.DRIPGREP_TEST_MYSQL_PASSWORD || "test";

async function connectWithRetry(retries = 20, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await mysql.createConnection({
        host,
        port,
        user,
        password,
        database,
        allowPublicKeyRetrieval: true,
      });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

const conn = await connectWithRetry();
try {
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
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
    await conn.query(`DROP TABLE IF EXISTS \`${tbl}\``);
  }
  await conn.query("SET FOREIGN_KEY_CHECKS = 1");

  await conn.query(`
    CREATE TABLE Artist (
      ArtistId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Album (
      AlbumId INT NOT NULL PRIMARY KEY,
      Title VARCHAR(160) NOT NULL,
      ArtistId INT NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE MediaType (
      MediaTypeId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Genre (
      GenreId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE Track (
      TrackId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(200) NOT NULL,
      AlbumId INT,
      MediaTypeId INT NOT NULL,
      GenreId INT,
      UnitPrice DECIMAL(10, 2) NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE Employee (
      EmployeeId INT NOT NULL PRIMARY KEY,
      LastName VARCHAR(20) NOT NULL,
      FirstName VARCHAR(20) NOT NULL,
      Title VARCHAR(30),
      Email VARCHAR(60)
    )
  `);
  await conn.query(`
    CREATE TABLE Customer (
      CustomerId INT NOT NULL PRIMARY KEY,
      FirstName VARCHAR(40) NOT NULL,
      LastName VARCHAR(20) NOT NULL,
      City VARCHAR(40),
      Country VARCHAR(40),
      Email VARCHAR(60) NOT NULL,
      SupportRepId INT
    )
  `);
  await conn.query(`
    CREATE TABLE Invoice (
      InvoiceId INT NOT NULL PRIMARY KEY,
      CustomerId INT NOT NULL,
      InvoiceDate DATETIME NOT NULL,
      BillingCity VARCHAR(40),
      Total DECIMAL(10, 2) NOT NULL,
      KEY IFK_InvoiceCustomerId (CustomerId)
    )
  `);
  await conn.query(`
    CREATE TABLE InvoiceLine (
      InvoiceLineId INT NOT NULL PRIMARY KEY,
      InvoiceId INT NOT NULL,
      TrackId INT NOT NULL,
      UnitPrice DECIMAL(10, 2) NOT NULL,
      Quantity INT NOT NULL
    )
  `);
  await conn.query(`
    CREATE TABLE Playlist (
      PlaylistId INT NOT NULL PRIMARY KEY,
      Name VARCHAR(120)
    )
  `);
  await conn.query(`
    CREATE TABLE PlaylistTrack (
      PlaylistId INT NOT NULL,
      TrackId INT NOT NULL,
      PRIMARY KEY (PlaylistId, TrackId)
    )
  `);

  await conn.query("INSERT INTO Artist VALUES (74, 'Faith No More'), (1, 'AC/DC')");
  await conn.query("INSERT INTO Album VALUES (74, 'Album Of The Year', 74), (1, 'For Those About To Rock', 1)");
  await conn.query("INSERT INTO MediaType VALUES (1, 'MPEG audio file')");
  await conn.query("INSERT INTO Genre VALUES (1, 'Rock')");
  await conn.query("INSERT INTO Track VALUES (930, 'She Loves Me Not', 74, 1, 1, 0.99), (932, 'Ashes To Ashes', 74, 1, 1, 0.99)");
  await conn.query("INSERT INTO Employee VALUES (5, 'Johnson', 'Steve', 'Sales Support Agent', 'steve@chinook.example')");

  const customers = [];
  for (let id = 1; id <= 59; id++) {
    if (id === 36) {
      customers.push([id, "Hannah", "Schneider", "Berlin", "Germany", "hannah.schneider@example.com", 5]);
    } else if (id === 38) {
      customers.push([id, "Niklas", "Schröder", "Berlin", "Germany", "nschroder@example.com", 5]);
    } else {
      customers.push([id, `First${id}`, `Last${id}`, "SampleCity", "SampleCountry", `user${id}@example.com`, 5]);
    }
  }
  await conn.query(
    "INSERT INTO Customer (CustomerId, FirstName, LastName, City, Country, Email, SupportRepId) VALUES ?",
    [customers]
  );

  await conn.query(
    "INSERT INTO Invoice VALUES (29, 36, '2009-05-05 00:00:00', 'Berlin', 1.98), (30, 36, '2009-06-10 00:00:00', 'Berlin', 3.96), (31, 1, '2009-07-01 00:00:00', 'SampleCity', 5.94)"
  );
  await conn.query(
    "INSERT INTO InvoiceLine VALUES (1, 29, 930, 0.99, 1), (2, 29, 932, 0.99, 1)"
  );
  await conn.query("INSERT INTO Playlist VALUES (1, 'Music')");
  await conn.query("INSERT INTO PlaylistTrack VALUES (1, 930), (1, 932)");

  console.log(`Seeded 11 Chinook CI tables (59 customers) in ${database}@${host}:${port}`);
} finally {
  await conn.end();
}
