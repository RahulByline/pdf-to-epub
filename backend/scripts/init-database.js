import mysql from 'mysql2/promise';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function initializeDatabase() {
  let connection;
  
  try {
    // First, connect without specifying database to create it if needed
    connection = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      port: process.env.DB_PORT || 3306,
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
    });

    console.log('✅ Connected to MySQL server');

    // Read schema file
    const schemaPath = path.join(__dirname, '..', 'database', 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');

    // Get database name from env or default
    const dbName = process.env.DB_NAME || 'epub_db';

    // Create database if it doesn't exist
    try {
      await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
      console.log(`  ✓ Database '${dbName}' created/verified`);
    } catch (error) {
      if (error.code !== 'ER_DB_CREATE_EXISTS') {
        throw error;
      }
      console.log(`  ⚠ Database '${dbName}' already exists`);
    }

    // Switch to the database
    await connection.query(`USE \`${dbName}\``);
    console.log(`  ✓ Using database '${dbName}'`);

    // Split by semicolons and filter out empty statements and comments
    const statements = schema
      .split(';')
      .map(stmt => {
        // Remove single-line comments
        return stmt.split('\n')
          .filter(line => !line.trim().startsWith('--'))
          .join('\n')
          .trim();
      })
      .filter(stmt => {
        // Filter out empty statements, USE statements (already handled), and CREATE DATABASE (already handled)
        return stmt.length > 0 && 
               !stmt.match(/^\s*USE\s+/i) && 
               !stmt.match(/^\s*CREATE\s+DATABASE/i);
      });

    console.log(`📄 Found ${statements.length} SQL statements to execute\n`);

    // Execute each statement
    for (let i = 0; i < statements.length; i++) {
      const statement = statements[i];
      if (statement.trim()) {
        try {
          await connection.query(statement);
          // Log table creation
          const match = statement.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i);
          if (match) {
            console.log(`  ✓ Created table: ${match[1]}`);
          }
        } catch (error) {
          // Ignore "table already exists" errors
          if (error.code === 'ER_TABLE_EXISTS_ERROR') {
            const match = statement.match(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i);
            if (match) {
              console.log(`  ⚠ Table already exists: ${match[1]}`);
            }
          } else {
            console.error(`  ✗ Error executing statement ${i + 1}:`, error.message);
            console.error(`  Statement: ${statement.substring(0, 100)}...`);
            throw error;
          }
        }
      }
    }

    console.log('\n✅ Database initialization completed successfully!');
    console.log('📊 All tables have been created/verified.');

  } catch (error) {
    console.error('\n❌ Database initialization failed:');
    console.error(error.message);
    process.exit(1);
  } finally {
    if (connection) {
      await connection.end();
      console.log('\n🔌 Database connection closed.');
    }
  }
}

// Run initialization
initializeDatabase();
