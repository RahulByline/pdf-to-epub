import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

dotenv.config();

async function migrate() {
  let connection;
  try {
    connection = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      port: process.env.DB_PORT || 3306,
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'epub_db',
    });

    console.log('✅ Connected to MySQL for migration');

    // MySQL 8 supports IF NOT EXISTS for ADD COLUMN
    const sql = `
      ALTER TABLE pdf_documents
      ADD COLUMN IF NOT EXISTS layout_type ENUM('REFLOWABLE', 'FIXED_LAYOUT')
      NOT NULL DEFAULT 'REFLOWABLE'
    `;

    await connection.execute(sql);
    console.log('✅ Added/verified column layout_type on pdf_documents');

    console.log('✅ Migration completed successfully');
  } catch (err) {
    console.error('❌ Migration failed:', err.message);
    process.exit(1);
  } finally {
    if (connection) {
      await connection.end();
      console.log('🔌 Connection closed');
    }
  }
}

migrate();

