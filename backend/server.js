import express from 'express';
import cors from 'cors';
import pg from 'pg';
import 'dotenv/config';
import { sendPumpEmail } from './mailer.js';

const { Pool } = pg;
const app = express();

// CORS ve JSON ayarları
app.use(cors());
app.use(express.json());

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// --- VERİTABANI OTOMATİK TAMİR (YAMA) KODU ---
async function updateDatabaseTables() {
    try {
        await pool.query(`ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS plant_type VARCHAR(50) DEFAULT 'tomato';`);
        await pool.query(`ALTER TABLE sensor_logs ADD COLUMN IF NOT EXISTS wifi_connected BOOLEAN DEFAULT true;`);
        console.log("✅ Veritabanındaki eksik sütunlar başarıyla onarıldı!");
    } catch (err) {
        console.error("⚠️ Veritabanı yama hatası (Arkadaşının tabloları hiç kurmamış olma ihtimali var):", err.message);
    }
}
// Uygulama başlarken tamiri çalıştır
updateDatabaseTables();

// --- GLOBAL DURUM DEĞİŞKENLERİ ---
let currentAiDecision = {
    action: 'monitoring',
    reason: 'Sistem başlatıldı, veri bekleniyor...',
    duration_sec: 0
};

// ESP32'den gelen fiziksel pompa durumu
let currentPumpStatus = false; 

// Manuel kontrol durumunu hafızada tutan kritik değişken (Buton hatasını çözen anahtar)
let manualOverride = 'OFF'; 

// --- BİTKİ PROFİLLERİ (Yapay Zeka bu eşiklere göre karar verecek) ---
const PLANT_PROFILES = {
    tomato: { name: 'Domates', minMoisture: 40 },
    pepper: { name: 'Biber', minMoisture: 35 },
    cucumber: { name: 'Salatalık', minMoisture: 50 },
    eggplant: { name: 'Patlıcan', minMoisture: 35 },
    lettuce: { name: 'Marul', minMoisture: 60 },     // Suyu çok sever
    strawberry: { name: 'Çilek', minMoisture: 45 },
    grass: { name: 'Çim', minMoisture: 55 },
    kalanchoe: { name: 'Kalanchoe', minMoisture: 25 }, // YENİ: Sukulent, çok az su ister
    other: { name: 'Diğer', minMoisture: 35 }
};

// ==========================================
// API ENDPOINT'LERİ
// ==========================================

// 1. AI Kararı
app.get('/api/v1/decision/latest', (req, res) => {
    res.json(currentAiDecision);
});

// 2. Sensörler ve Anlık Durum
app.get('/api/sensors/latest', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM sensor_logs ORDER BY recorded_at DESC LIMIT 1');
        const row = result.rows[0];
        
        if (row) {
            res.json({
                soilMoisture: Number(row.soil_moisture) || 0,
                temperature: Number(row.temperature) || 24.5,
                humidity: Number(row.humidity) || 45,
                rainProb: Number(row.rain_probability) || 0,
                rainProbability: Number(row.rain_probability) || 0,
                isRaining: Boolean(row.is_raining),
                batteryLevel: Number(row.battery_level) || 0,
                batteryVoltage: Number(row.battery_voltage) || 0,
                wifiConnected: Boolean(row.wifi_connected),
                pumpStatus: currentPumpStatus // ESP32'nin ilettiği gerçek durum
            });
        } else {
            res.status(404).json({ message: "Henüz veri yok" });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 3. Sulama Geçmişi
app.get('/api/history', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM irrigation_history ORDER BY start_time DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 4. Bildirimler
app.get('/api/notifications', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM notifications ORDER BY timestamp DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 5. Bildirimleri Okundu İşaretleme
app.put('/api/notifications/:id/read', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET read = true WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/notifications/read-all', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET read = true WHERE read = false');
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 6. Manuel Pompa Kontrolü (GÜNCELLENDİ: Global Override eklendi)
app.post('/api/pump/control', async (req, res) => {
    const { action, moistureBefore, duration } = req.body;

    try {
        // Manuel durumu global değişkene kaydet (AI'nın görmesi için)
        manualOverride = action; 
        console.log(`\n--- 🕹️ MANUEL KOMUT ALINDI: ${action} ---`);

        if (action === 'ON') {
            await pool.query(
                "INSERT INTO notifications (type, title, message, read, timestamp) VALUES ($1, $2, $3, $4, $5)",
                ['info', 'Manuel Sulama', 'Kullanıcı pompayı manuel olarak başlattı.', false, new Date()]
            );
            sendPumpEmail('ON', { mode: 'Manuel' });
            
        } else if (action === 'OFF') {
            const finalDuration = parseFloat(duration) || 1.0;
            const mb = parseFloat(moistureBefore) || 50;
            const moistureAfter = mb + 5;
            
            await pool.query(
                `INSERT INTO irrigation_history (start_time, duration_minutes, trigger_type, moisture_before, moisture_after, liters_consumed) 
                 VALUES ($1, $2, $3, $4, $5, $6)`, 
                [new Date(), finalDuration, 'Manual', mb, moistureAfter, 4.5]
            );
            sendPumpEmail('OFF', { mode: 'Manuel', duration: finalDuration, moistureBefore: mb, moistureAfter: moistureAfter });
        }
        res.json({ success: true, currentManualStatus: manualOverride });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 7. Raporlar (Reports - Orijinal Uzun SQL Sorguları Korundu)
app.get('/api/reports', async (req, res) => {
    const { period } = req.query; // 'Daily', 'Weekly', 'Monthly'
    let query = "";

    try {
        if (period === 'Weekly') {
            query = `
                SELECT 
                    to_char(date_trunc('week', start_time), 'Mon DD') || ' - ' || to_char(date_trunc('week', start_time) + interval '6 days', 'Mon DD') as date,
                    SUM(liters_consumed) as liters,
                    SUM(duration_minutes) as duration
                FROM irrigation_history
                WHERE start_time > NOW() - interval '12 weeks'
                GROUP BY date_trunc('week', start_time)
                ORDER BY date_trunc('week', start_time) ASC;
            `;
        } else if (period === 'Monthly') {
            query = `
                SELECT 
                    to_char(start_time, 'Mon YYYY') as date,
                    SUM(liters_consumed) as liters,
                    SUM(duration_minutes) as duration
                FROM irrigation_history
                WHERE start_time > NOW() - interval '6 months'
                GROUP BY date_trunc('month', start_time), date
                ORDER BY date_trunc('month', start_time) ASC;
            `;
        } else {
            query = `
                SELECT 
                    to_char(start_time, 'Mon DD') as date,
                    SUM(liters_consumed) as liters,
                    SUM(duration_minutes) as duration
                FROM irrigation_history
                WHERE start_time > NOW() - interval '30 days'
                GROUP BY date_trunc('day', start_time), date
                ORDER BY date_trunc('day', start_time) ASC;
            `;
        }

        const result = await pool.query(query);
        const rows = result.rows.map(r => ({
            date: r.date,
            liters: Math.round(parseFloat(r.liters || 0)),
            duration: Math.round(parseFloat(r.duration || 0)),
            rainSkips: 0
        }));
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 8. Sistem Ayarları
app.get('/api/settings', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM system_settings WHERE id = 1');
        if (result.rows.length === 0) {
            return res.json({ 
                moisture_threshold_low: 35, 
                moisture_threshold_high: 80, 
                rain_probability_threshold: 50, 
                push_notifications: true 
            });
        }
        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/settings', async (req, res) => {
    const {
        plantType, 
        moistureThresholdLow, 
        moistureThresholdHigh, 
        rainProbabilityThreshold,
        pushNotifications, 
        emailNotifications, 
        deepSleepInterval, 
        maxPumpRuntime
    } = req.body;

    try {
        await pool.query(
            `UPDATE system_settings 
             SET plant_type = $1, 
                 moisture_threshold_low = $2, 
                 moisture_threshold_high = $3, 
                 rain_probability_threshold = $4, 
                 push_notifications = $5,
                 email_notifications = $6, 
                 deep_sleep_interval = $7, 
                 max_pump_runtime = $8, 
                 updated_at = NOW() 
             WHERE id = 1`,
            [plantType || 'tomato', moistureThresholdLow, moistureThresholdHigh, rainProbabilityThreshold, pushNotifications, emailNotifications, deepSleepInterval, maxPumpRuntime]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// 9. Login (Kullanıcı Girişi)
app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
        if (result.rows.length > 0 && result.rows[0].password_hash === password) {
            res.json({
                success: true,
                user: { id: result.rows[0].id, name: result.rows[0].full_name, role: result.rows[0].role }
            });
        } else {
            res.status(401).json({ success: false, message: 'Hatalı kullanıcı adı veya şifre' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// ==========================================
// YAPAY ZEKA (AI) KARAR MOTORU
// ==========================================

// Yardımcı Fonksiyon: Hava Durumu Çekme
async function getLiveWeather() {
    try {
        const url = "https://api.open-meteo.com/v1/forecast?latitude=39.9199&longitude=32.8543&hourly=temperature_2m,relative_humidity_2m,precipitation_probability&timezone=auto&forecast_days=1";
        const response = await fetch(url);
        const data = await response.json();
        const currentHour = new Date().getHours();
        
        return {
            temp: data.hourly.temperature_2m[currentHour],
            humidity: data.hourly.relative_humidity_2m[currentHour],
            rainProb: data.hourly.precipitation_probability[currentHour]
        };
    } catch (err) {
        console.error("☁️ Hava API Hatası:", err.message);
        return { temp: 24, humidity: 50, rainProb: 0 }; 
    }
}

// Ana ESP32 Veri Alım ve Karar Rotası (DÜZELTİLDİ VE FULL DETAYLI)
app.post('/api/sensors/data', async (req, res) => {
    const { soil_moisture, is_raining, battery_voltage, battery_level, pump_status } = req.body;

    try {
        const now = new Date();
        const weather = await getLiveWeather();

        // 1. Fiziksel Pompa Durumunu Güncelle
        currentPumpStatus = pump_status || false;

        // 2. Sensör Verilerini Veritabanına Yaz
        await pool.query(
            `INSERT INTO sensor_logs 
            (soil_moisture, temperature, humidity, rain_probability, is_raining, battery_voltage, battery_level, wifi_connected, recorded_at) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [soil_moisture, weather.temp, weather.humidity, weather.rainProb, is_raining, battery_voltage, battery_level, true, now]
        );

        // 3. Karar Eşiklerini ve Bitki Türünü Çek
        const settingsRes = await pool.query("SELECT plant_type, rain_probability_threshold FROM system_settings WHERE id=1");
        
        const currentPlant = settingsRes.rows[0]?.plant_type || 'tomato';
        const plantInfo = PLANT_PROFILES[currentPlant];
        
        const moistureThreshold = plantInfo.minMoisture; 
        const rainThreshold = settingsRes.rows[0]?.rain_probability_threshold || 50;

        let action = "monitoring";
        let duration = 0;
        const currentHour = now.getHours();

        // 4. KURAL TABANLI YAPAY ZEKA (Karar Hiyerarşisi)
        
        // ÖNCELİK 1: MANUEL OVERRIDE (Eğer kullanıcı butona bastıysa yağmur vs dinleme!)
        if (manualOverride === 'ON') {
            action = "pump_on";
            duration = 10;
            currentAiDecision = {
                action: 'pump_on',
                reason: 'MANUEL MOD: Kullanıcı komutuyla sulama aktif hale getirildi.',
                duration_sec: 600
            };
        }
        // ÖNCELİK 2: NORMAL AI MANTIĞI (Toprak kuru mu?)
        else if (soil_moisture < moistureThreshold && !is_raining && weather.rainProb < rainThreshold) {
            
            // Kural 2.1: Kalanchoe'ye Özel Biyolojik Uyku (Dormancy) Koruması
            if (currentPlant === 'kalanchoe' && weather.temp >= 33) {
                action = "skip";
                currentAiDecision = {
                    action: 'skip',
                    reason: `Kritik Sıcaklık (${weather.temp}°C): Kalanchoe yüksek sıcaklıklarda uyku moduna geçer.`,
                    duration_sec: 0
                };
            }
            // Kural 2.2: Buharlaşma Koruması (Öğle Sıcağı İptali)
            else if (currentHour >= 12 && currentHour <= 15 && soil_moisture > 20) {
                action = "skip";
                currentAiDecision = {
                    action: 'skip',
                    reason: `Öğle sıcağı: ${plantInfo.name} için nem düşük ancak buharlaşmayı önlemek için ertelendi.`,
                    duration_sec: 0
                };
            } 
            // Kural 2.3: Normal Sulama Başlat
            else {
                action = "pump_on";
                duration = 15;
                
                currentAiDecision = {
                    action: 'pump_on',
                    reason: `${plantInfo.name} bitkisinin suya ihtiyacı var! (Nem: %${Math.round(soil_moisture)}).`,
                    duration_sec: 900 
                };

                // Sulama Geçmişine Kaydet
                await pool.query(
                    `INSERT INTO irrigation_history (start_time, duration_minutes, trigger_type, moisture_before, moisture_after, liters_consumed) 
                     VALUES ($1, $2, $3, $4, $5, $6)`,
                    [now, duration, 'Automatic AI', soil_moisture, soil_moisture + 20, 10.5]
                );
                
                // Bildirim Gönder
                await pool.query(
                    `INSERT INTO notifications (type, title, message, read, timestamp) 
                     VALUES ('info', 'Akıllı Sulama', $1 || ' bitkisi için sulama başladı.', false, $2)`,
                    [plantInfo.name, now]
                );
            }
        } 
        // ÖNCELİK 3: YAĞMUR KORUMASI
        else if (weather.rainProb >= rainThreshold || is_raining) {
            action = "skip";
            currentAiDecision = {
                action: 'skip',
                reason: `Yağış ihtimali yüksek (%${weather.rainProb}). Su tasarrufu sağlandı.`,
                duration_sec: 0
            };
        } 
        // ÖNCELİK 4: NORMAL İZLEME
        else {
            currentAiDecision = {
                action: 'monitoring',
                reason: `${plantInfo.name} bitkisinin nem seviyesi ideal (%${Math.round(soil_moisture)}).`,
                duration_sec: 0
            };
        }

        // --- DEBUG BÖLÜMÜ (Terminalden takip için) ---
        console.log(`[VERİ] Nem: %${soil_moisture} | Manuel: ${manualOverride} | Karar: ${action}`);

        // 5. ESP32'ye Yanıt Gönder (GÜNCELLENDİ: Gerçek Karar ve Sıcaklık)
        res.json({ 
            success: true, 
            action: action, 
            duration: duration, 
            weather: { temp: weather.temp } 
        });

    } catch (err) {
        console.error("❌ Veri işleme hatası:", err.message);
        res.status(500).json({ error: err.message });
    }
});

// Sunucuyu Başlat
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Backend ${PORT} portunda çalışıyor!`));