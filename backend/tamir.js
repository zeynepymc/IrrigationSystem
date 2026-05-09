import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

async function fixDatabase() {
    try {
        console.log("🛠️ Veritabanına bağlanılıyor ve eksik sütunlar onarılıyor...");
        
        // Eksik olan Kalanchoe (plant_type) sütununu ekler
        await pool.query(`ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS plant_type VARCHAR(50) DEFAULT 'tomato';`);
        
        // Eksik olan Wi-Fi durum sütununu ekler
        await pool.query(`ALTER TABLE sensor_logs ADD COLUMN IF NOT EXISTS wifi_connected BOOLEAN DEFAULT true;`);
        
        console.log("✅ İŞLEM BAŞARILI! Veritabanı artık kusursuz.");
        process.exit(0);
    } catch (err) {
        console.error("❌ HATA OLUŞTU:", err.message);
        process.exit(1);
    }
}

fixDatabase();