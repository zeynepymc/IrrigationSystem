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

// 🛡️ KALKAN 1: ESP32 Bağlantı Kopması ve Hatalı Paket Koruması
app.use((err, req, res, next) => {
    if (err.type === 'request.aborted' || err.type === 'entity.parse.failed') {
        console.error("⚠️ ESP32 bağlantıyı kopardı veya hatalı veri yolladı. Çökme engellendi.");
        return res.status(400).json({ error: "İstek yarıda kesildi." });
    }
    next(err);
});

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// --- VERİTABANI OTOMATİK KURULUM VE TAMİR KODU ---
async function updateDatabaseTables() {
    try {
        console.log("🛠️ Veritabanı kontrol ediliyor, eksik tablolar sıfırdan oluşturuluyor...");
        
        await pool.query(`
            CREATE TABLE IF NOT EXISTS sensor_logs (
                id SERIAL PRIMARY KEY, soil_moisture NUMERIC, temperature NUMERIC,
                humidity NUMERIC, rain_probability NUMERIC, is_raining BOOLEAN,
                battery_voltage NUMERIC, battery_level NUMERIC, wifi_connected BOOLEAN DEFAULT true, recorded_at TIMESTAMP
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS system_settings (
                id SERIAL PRIMARY KEY, plant_type VARCHAR(50) DEFAULT 'tomato',
                moisture_threshold_low INT DEFAULT 35, moisture_threshold_high INT DEFAULT 80,
                rain_probability_threshold INT DEFAULT 50, push_notifications BOOLEAN DEFAULT true,
                email_notifications BOOLEAN DEFAULT false, deep_sleep_interval INT DEFAULT 60,
                max_pump_runtime INT DEFAULT 15, updated_at TIMESTAMP
            );
        `);
        
        await pool.query(`INSERT INTO system_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS irrigation_history (
                id SERIAL PRIMARY KEY, start_time TIMESTAMP, duration_minutes NUMERIC,
                trigger_type VARCHAR(50), moisture_before NUMERIC, moisture_after NUMERIC, liters_consumed NUMERIC
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS notifications (
                id SERIAL PRIMARY KEY, type VARCHAR(50), title VARCHAR(255),
                message TEXT, read BOOLEAN DEFAULT false, timestamp TIMESTAMP
            );
        `);

        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY, username VARCHAR(50) UNIQUE, password_hash VARCHAR(255),
                full_name VARCHAR(100), role VARCHAR(50)
            );
        `);

        await pool.query(`ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS plant_type VARCHAR(50) DEFAULT 'tomato';`);
        await pool.query(`ALTER TABLE sensor_logs ADD COLUMN IF NOT EXISTS wifi_connected BOOLEAN DEFAULT true;`);
        
        console.log("✅ Veritabanı tabloları ve yamalar başarıyla kuruldu!");
    } catch (err) {
        console.error("⚠️ Veritabanı kurulum hatası:", err.message);
    }
}
updateDatabaseTables();

// --- GLOBAL DURUM DEĞİŞKENLERİ ---
let currentAiDecision = {
    action: 'monitoring',
    reason: 'Sistem başlatıldı, veri bekleniyor...',
    duration_sec: 0,
    next_check_min: 30
};

let currentPumpStatus = false; 
let manualOverride = 'OFF'; 
let manualTimeout; // 🛡️ KALKAN 2 İÇİN: Manuel mod zamanlayıcısı

// --- BİTKİ PROFİLLERİ ---
const PLANT_PROFILES = {
    tomato: { name: 'Domates', minMoisture: 40 },
    pepper: { name: 'Biber', minMoisture: 35 },
    cucumber: { name: 'Salatalık', minMoisture: 50 },
    eggplant: { name: 'Patlıcan', minMoisture: 35 },
    lettuce: { name: 'Marul', minMoisture: 60 },
    strawberry: { name: 'Çilek', minMoisture: 45 },
    grass: { name: 'Çim', minMoisture: 55 },
    kalanchoe: { name: 'Kalanchoe', minMoisture: 25 },
    other: { name: 'Diğer', minMoisture: 35 }
};

// ==========================================
// API ENDPOINT'LERİ
// ==========================================

app.get('/api/v1/decision/latest', (req, res) => res.json(currentAiDecision));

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
                pumpStatus: currentPumpStatus
            });
        } else res.status(404).json({ message: "Henüz veri yok" });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/history', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM irrigation_history ORDER BY start_time DESC');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/notifications', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM notifications ORDER BY timestamp DESC');
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/notifications/:id/read', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET read = true WHERE id = $1', [req.params.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/notifications/read-all', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET read = true WHERE read = false');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/pump/control', async (req, res) => {
    const { action, moistureBefore, duration } = req.body;
    try {
        manualOverride = action; 
        console.log(`\n--- 🕹️ MANUEL KOMUT ALINDI: ${action} ---`);

        // 🛡️ KALKAN 2: Otomatik Zaman Aşımı
        clearTimeout(manualTimeout); 

        if (action === 'ON') {
            manualTimeout = setTimeout(() => {
                manualOverride = 'OFF';
                console.log("⏱️ Otomatik Güvenlik: Manuel mod 5 dakika dolduğu için iptal edildi.");
            }, 5 * 60 * 1000);

            await pool.query(
                "INSERT INTO notifications (type, title, message, read, timestamp) VALUES ($1, $2, $3, $4, $5)",
                ['info', 'Manuel Sulama', 'Kullanıcı pompayı manuel olarak başlattı.', false, new Date()]
            );
            sendPumpEmail('ON', { mode: 'Manuel' });
        } else if (action === 'OFF') {
            const finalDuration = parseFloat(duration) || 1.0;
            const mb = parseFloat(moistureBefore) || 50;
            await pool.query(
                `INSERT INTO irrigation_history (start_time, duration_minutes, trigger_type, moisture_before, moisture_after, liters_consumed) 
                 VALUES ($1, $2, $3, $4, $5, $6)`, 
                [new Date(), finalDuration, 'Manual', mb, mb + 5, 4.5]
            );
            sendPumpEmail('OFF', { mode: 'Manuel', duration: finalDuration, moistureBefore: mb, moistureAfter: mb + 5 });
        }
        res.json({ success: true, currentManualStatus: manualOverride });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/reports', async (req, res) => {
    const { period } = req.query;
    let query = "";
    try {
        if (period === 'Weekly') {
            query = `SELECT to_char(date_trunc('week', start_time), 'Mon DD') || ' - ' || to_char(date_trunc('week', start_time) + interval '6 days', 'Mon DD') as date, SUM(liters_consumed) as liters, SUM(duration_minutes) as duration FROM irrigation_history WHERE start_time > NOW() - interval '12 weeks' GROUP BY date_trunc('week', start_time) ORDER BY date_trunc('week', start_time) ASC;`;
        } else if (period === 'Monthly') {
            query = `SELECT to_char(start_time, 'Mon YYYY') as date, SUM(liters_consumed) as liters, SUM(duration_minutes) as duration FROM irrigation_history WHERE start_time > NOW() - interval '6 months' GROUP BY date_trunc('month', start_time), date ORDER BY date_trunc('month', start_time) ASC;`;
        } else {
            query = `SELECT to_char(start_time, 'Mon DD') as date, SUM(liters_consumed) as liters, SUM(duration_minutes) as duration FROM irrigation_history WHERE start_time > NOW() - interval '30 days' GROUP BY date_trunc('day', start_time), date ORDER BY date_trunc('day', start_time) ASC;`;
        }
        const result = await pool.query(query);
        const rows = result.rows.map(r => ({
            date: r.date,
            liters: Math.round(parseFloat(r.liters || 0)),
            duration: Math.round(parseFloat(r.duration || 0)),
            rainSkips: 0
        }));
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/settings', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM system_settings WHERE id = 1');
        if (result.rows.length === 0) return res.json({ moisture_threshold_low: 35, moisture_threshold_high: 80, rain_probability_threshold: 50, push_notifications: true });
        res.json(result.rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/settings', async (req, res) => {
    const { plantType, moistureThresholdLow, moistureThresholdHigh, rainProbabilityThreshold, pushNotifications, emailNotifications, deepSleepInterval, maxPumpRuntime } = req.body;
    try {
        await pool.query(
            `UPDATE system_settings SET plant_type = $1, moisture_threshold_low = $2, moisture_threshold_high = $3, rain_probability_threshold = $4, push_notifications = $5, email_notifications = $6, deep_sleep_interval = $7, max_pump_runtime = $8, updated_at = NOW() WHERE id = 1`,
            [plantType || 'tomato', moistureThresholdLow, moistureThresholdHigh, rainProbabilityThreshold, pushNotifications, emailNotifications, deepSleepInterval, maxPumpRuntime]
        );
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
        if (result.rows.length > 0 && result.rows[0].password_hash === password) {
            res.json({ success: true, user: { id: result.rows[0].id, name: result.rows[0].full_name, role: result.rows[0].role } });
        } else res.status(401).json({ success: false, message: 'Hatalı kullanıcı adı veya şifre' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// YAPAY ZEKA (AI) KARAR MOTORU - CEREBRAS
// ==========================================

async function getLiveWeather() {
    try {
        // YENİ: Dizi indeksi hatasını (Saat dilimi kaymasını) önlemek için anlık 'current' verisini çekiyoruz
        const url = "https://api.open-meteo.com/v1/forecast?latitude=39.9199&longitude=32.8543&current=temperature_2m,relative_humidity_2m&hourly=precipitation_probability&timezone=auto&forecast_days=1";
        const response = await fetch(url);
        
        if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
        
        const data = await response.json();
        
        // Yağmur ihtimali dizi olduğu için güvenli indeksleme yapıyoruz
        const currentHour = new Date().getHours();
        const rainProbArray = data.hourly?.precipitation_probability || [];
        const safeRainProb = rainProbArray[currentHour] !== undefined ? rainProbArray[currentHour] : 0;

        return {
            temp: data.current?.temperature_2m || 24.5,
            humidity: data.current?.relative_humidity_2m || 50,
            rainProb: safeRainProb,
            unavailable: false
        };
    } catch (err) {
        console.error("☁️ Hava API Hatası:", err.message);
        return { temp: 24.5, humidity: 50, rainProb: 0, unavailable: true }; 
    }
}

function getSafeDefault() {
    return {
        action: 'SKIP',
        duration_sec: 0,
        next_check_min: 30, 
        reason: 'Güvenlik Filtresi: Veri eksik veya LLM hatası.'
    };
}

// Ana ESP32 Veri Alım ve Karar Rotası
app.post('/api/sensors/data', async (req, res) => {
    const { soil_moisture, is_raining, battery_voltage, battery_level, pump_status, water_empty } = req.body;

    try {
        const now = new Date();
        const weather = await getLiveWeather();
        currentPumpStatus = pump_status || false;

        // 1. Sensör Verilerini Veritabanına Yaz
        await pool.query(
            `INSERT INTO sensor_logs (soil_moisture, temperature, humidity, rain_probability, is_raining, battery_voltage, battery_level, wifi_connected, recorded_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [soil_moisture, weather.temp, weather.humidity, weather.rainProb, is_raining, battery_voltage, battery_level, true, now]
        );

        // 2. Bağlam (Context) Çekimi
        let hoursSinceLastIrrigation = 999;
        try {
            const lastIrrigRes = await pool.query('SELECT start_time FROM irrigation_history ORDER BY start_time DESC LIMIT 1');
            if (lastIrrigRes.rows.length > 0) {
                const lastTime = new Date(lastIrrigRes.rows[0].start_time);
                hoursSinceLastIrrigation = (now - lastTime) / (1000 * 60 * 60);
            }
        } catch (e) { console.error("Geçmiş veri okunamadı:", e.message); }

        const settingsRes = await pool.query("SELECT plant_type FROM system_settings WHERE id=1");
        const currentPlant = settingsRes.rows[0]?.plant_type || 'tomato';
        const plantInfo = PLANT_PROFILES[currentPlant] || PLANT_PROFILES['other'];
        const currentHour = now.getHours();

        // ---------------------------------------------------------
        // AŞAMA 1: ÖN KURALLAR (PRE-RULES) & DONANIM KORUMASI
        // ---------------------------------------------------------
        let finalDecision = null;
        let isRainingSafe = (is_raining == 1 || is_raining === '1' || is_raining === true || String(is_raining).toLowerCase() === 'true');

        if (isRainingSafe && hoursSinceLastIrrigation > 48) {
            console.warn("⚠️ SENSÖR ZEHİRLENMESİ: 48 saattir yağmur uyarısı var! Sensör baypas ediliyor.");
            isRainingSafe = false;
        }

        // 🛡️ KALKAN 3: DONANIMSAL SU BİTTİ ALARMI
        if (water_empty == 1 || water_empty === '1' || water_empty === true || String(water_empty).toLowerCase() === 'true') {
            manualOverride = "OFF"; 
            finalDecision = { 
                action: 'SKIP', 
                duration_sec: 0, 
                next_check_min: 10, 
                reason: 'KIRMIZI ALARM: Su tankı boş! Donanımsal koruma devrede, pompa kilitlendi.' 
            };
        }
        else if (manualOverride === 'ON') {
            finalDecision = { action: 'IRRIGATE', duration_sec: 30, next_check_min: 15, reason: 'MANUEL KONTROL: Kullanıcı Override.' };
        } 
        else if (isRainingSafe) {
            finalDecision = { action: 'SKIP', duration_sec: 0, next_check_min: 60, reason: 'Ön Kural: Yağmur yağıyor, sulama iptal.' };
        } 
        else if (soil_moisture >= 80) {
            finalDecision = { action: 'SKIP', duration_sec: 0, next_check_min: 120, reason: 'Ön Kural: Toprak çok nemli (%80+).' };
        }

        // ---------------------------------------------------------
        // AŞAMA 2: LLM KARARI (CEREBRAS AI)
        // ---------------------------------------------------------
        if (!finalDecision) {
            const systemPrompt = `You are an intelligent irrigation controller operating in Ankara, Turkey.
Ankara has a semi-arid climate. Weight rain forecasts heavily.
Hardware info:
- Pump capacity: Small test system
- Maximum allowed irrigation duration: 5 seconds (STRICT TEST MODE LIMIT)
Plant info:
- Plant type: ${plantInfo.name}
- Target Minimum Moisture: ${plantInfo.minMoisture}% 
- (Strict Instruction: If soil moisture is below this threshold, you should prioritize IRRIGATE unless there is a high probability of rain).

Your response must always be valid JSON in exactly this format:
{
  "action": "IRRIGATE" or "SKIP",
  "duration_sec": <integer, 0-5>,
  "next_check_min": <integer, 10-240>,
  "reason": "<very short explanation, maximum 10 words in English>"
}`;
            
            const userPrompt = `Current sensor readings:
- Soil moisture: ${soil_moisture}%
- Rain sensor: ${isRainingSafe ? "raining" : "dry"}

Weather forecast (next 3 hours, Ankara):
${weather.unavailable ? "WEATHER FORECAST UNAVAILABLE! Be conservative with water. Do short irrigation if needed and keep next check short." : `- Rain probability: ${weather.rainProb}%\n- Temperature: ${weather.temp}°C\n- Relative humidity: ${weather.humidity}%`}

Context:
- Current time: ${currentHour}:00
- Last irrigation: ${hoursSinceLastIrrigation.toFixed(1)} hours ago

Make an irrigation decision.`;

            try {
                const llmResponse = await fetch("https://api.cerebras.ai/v1/chat/completions", {
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${process.env.CEREBRAS_API_KEY}`,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        model: "llama3.1-8b",
                        messages: [
                            { role: "system", content: systemPrompt },
                            { role: "user", content: userPrompt }
                        ],
                        response_format: { type: "json_object" }
                    })
                });

                if (!llmResponse.ok) throw new Error(`Cerebras Error: ${llmResponse.status}`);
                const data = await llmResponse.json();
                finalDecision = JSON.parse(data.choices[0].message.content);
            } catch (err) {
                console.error("LLM Çağrı Hatası:", err.message);
                finalDecision = getSafeDefault();
            }
        }

        // ---------------------------------------------------------
        // AŞAMA 3: SON KURALLAR (POST-RULES) & KATI DOĞRULAMA 
        // ---------------------------------------------------------
        let actionStr = String(finalDecision.action).toUpperCase() === 'IRRIGATE' ? 'IRRIGATE' : 'SKIP';

        // TEST MODU 1: Eğer karar sulama ise süre KESİNLİKLE 2 saniye olsun. Değilse 0.
        let durSec = (actionStr === 'IRRIGATE') ? 2 : 0;

        finalDecision = {
            action: actionStr,
            duration_sec: durSec,
            reason: finalDecision.reason || "Karar onaylandı."
        };

        currentAiDecision = {
            action: finalDecision.action === 'IRRIGATE' ? 'pump_on' : 'skip',
            reason: finalDecision.reason,
            duration_sec: finalDecision.duration_sec,
            next_check_min: "TEST MODU (10 Saniye)"
        };

        // YENİ: Terminal (Serial Monitor benzeri) üzerinden AI kararlarını net okuman için dev log ekranı
        console.log(`\n===========================================`);
        console.log(`🤖 YAPAY ZEKA (LLM) TEST ÇIKTISI`);
        console.log(`===========================================`);
        console.log(`🌡️  Hava Durumu : ${weather.temp}°C | %${weather.rainProb} Yağmur İhtimali`);
        console.log(`💧 Toprak Nemi  : %${soil_moisture}`);
        console.log(`🧠 AI Kararı    : ${finalDecision.action}`);
        console.log(`⏱️  Sulama Süresi: ${finalDecision.duration_sec} saniye`);
        console.log(`⏳ Bekleme      : Test Modu (10 Saniye)`);
        console.log(`💬 AI Nedeni    : ${finalDecision.reason}`);
        console.log(`===========================================\n`);

        // YENİ: Node.js terminalinde sıcaklığı canlı takip edebilmen için log güncellendi
        console.log(`[AI KARARI] Sıcaklık: ${weather.temp}°C | Nem: %${soil_moisture} | Karar: ${finalDecision.action} | Süre: ${finalDecision.duration_sec}sn | Sonraki Kontrol: ${finalDecision.next_check_min}dk`);

        // ---------------------------------------------------------
        // AŞAMA 4: ASENKRON VERİTABANI YAZMA (ÇÖKME KORUMALI)
        // ---------------------------------------------------------
        if (finalDecision.action === 'IRRIGATE') {
            const durMin = finalDecision.duration_sec / 60.0;
            const liters = durMin * 2; 
            
            (async () => {
                try {
                    await pool.query(
                        `INSERT INTO irrigation_history (start_time, duration_minutes, trigger_type, moisture_before, moisture_after, liters_consumed) 
                         VALUES ($1, $2, $3, $4, $5, $6)`,
                        [now, durMin, manualOverride === 'ON' ? 'Manual' : 'Cerebras AI', soil_moisture, soil_moisture + 15, liters]
                    );
                    await pool.query(
                        `INSERT INTO notifications (type, title, message, read, timestamp) 
                         VALUES ('info', 'Yapay Zeka Sulaması', $1, false, $2)`,
                        [`${plantInfo.name} bitkisi sulandı. Süre: ${finalDecision.duration_sec}sn. Neden: ${finalDecision.reason}`, now]
                    );
                } catch (dbErr) {
                    console.error("⚠️ Asenkron Veritabanı Loglama Hatası:", dbErr.message);
                }
            })();
        }

        // 5. ESP32'ye Yanıt Gönder
        res.json({ 
            success: true, 
            action: finalDecision.action === 'IRRIGATE' ? 'pump_on' : 'skip', 
            duration: finalDecision.duration_sec,
            reason: finalDecision.reason, // ESP32'nin okuyabilmesi için bu satırı ekledik
            weather: { temp: weather.temp } 
        });

    } catch (err) {
        console.error("❌ Kritik İşlem Hatası:", err.message);
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Backend ${PORT} portunda çalışıyor!`));