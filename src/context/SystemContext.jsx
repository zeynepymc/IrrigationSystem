import { createContext, useContext, useState, useCallback, useEffect } from 'react'

const SystemContext = createContext(null)

const DEFAULT_SENSORS = {
  soilMoisture: 0, 
  temperature: 0, 
  humidity: 0,
  rainProbability: 0, 
  isRaining: false, 
  batteryLevel: 0,
  batteryVoltage: 0, 
  wifiConnected: false,
}

export function SystemProvider({ children }) {
  // ==========================================
  // 1. STATE TANIMLAMALARI (TÜM DEĞİŞKENLER)
  // ==========================================
  
  // Dashboard & Sensör Verileri
  const [sensors, setSensors] = useState(DEFAULT_SENSORS)
  const [systemHealth, setSystemHealth] = useState('waiting')
  
  // Yapay Zeka Karar Verileri
  const [aiDecision, setAiDecision] = useState({
    action: 'monitoring',
    message: 'Sensör verisi bekleniyor...',
    irrigationMinutes: 0,
  })

  // Pompa & Kontrol Sayfası Verileri
  const [pumpStatus, setPumpStatus] = useState(false)
  const [controlMode, setControlMode] = useState('automatic')
  const [manualStartTime, setManualStartTime] = useState(null)

  // Ayarlar Sayfası Verileri
  const [settings, setSettings] = useState({
    plantType: 'tomato', 
    moistureThresholdLow: 35, 
    moistureThresholdHigh: 80,
    rainProbabilityThreshold: 50, 
    pushNotifications: true, 
    emailNotifications: false,
    deepSleepInterval: 15, 
    maxPumpRuntime: 20
  })

  // Bildirimler Sayfası Verileri
  const [notifications, setNotifications] = useState([])
  const unreadCount = notifications.filter(n => !n.read).length

  // Sistem Durumu Sayfası Verileri (Bileşen Sağlığı)
  const [componentStatus, setComponentStatus] = useState({ 
    esp32: 'online', 
    moistureSensor: 'active', 
    rainSensor: 'active', 
    pump: 'active', 
    solarPanel: 'charging', 
    battery: 'healthy' 
  })
  const [faultLog, setFaultLog] = useState([])

  // ==========================================
  // 2. BACKEND'DEN VERİ ÇEKME FONKSİYONU
  // ==========================================
  const fetchAllData = useCallback(async () => {
    try {
      // A. Sensörler ve ESP32 Pompa Durumu
      const sensorRes = await fetch('http://localhost:3001/api/sensors/latest');
      if (sensorRes.ok) {
        const sData = await sensorRes.json();
        setSensors({
          soilMoisture: Math.round(sData.soilMoisture || sData.soil_moisture || 0),
          temperature: Math.round(sData.temperature || 0),
          humidity: Math.round(sData.humidity || 0),
          rainProbability: Math.round(sData.rainProbability || sData.rainProb || 0),
          isRaining: Boolean(sData.isRaining),
          batteryLevel: Math.round(sData.batteryLevel || 0),
          batteryVoltage: sData.batteryVoltage || 0,
          wifiConnected: true
        });
        
        // YENİ: ESP32'nin anlık pompa durumunu ekrana yansıt
        setPumpStatus(Boolean(sData.pumpStatus));
      } else {
        setSensors(prev => ({ ...prev, wifiConnected: false }));
      }

      // B. AI Kararını Çekme
      const decisionRes = await fetch('http://localhost:3001/api/v1/decision/latest');
      if (decisionRes.ok) {
        const dData = await decisionRes.json();
        setAiDecision({
          action: dData.action ? dData.action.toLowerCase() : 'monitoring',
          message: dData.reason || 'Sistem stabil',
          irrigationMinutes: dData.duration_sec ? (dData.duration_sec / 60) : 0
        });
      }

      // C. Bildirimleri Çekme
      const notifRes = await fetch('http://localhost:3001/api/notifications');
      if (notifRes.ok) {
        const nData = await notifRes.json();
        setNotifications(nData);
      }

      // D. Ayarları Çekme (Bitki Türü Dahil)
      const settingsRes = await fetch('http://localhost:3001/api/settings');
      if (settingsRes.ok) {
        const setReq = await settingsRes.json();
        setSettings(prev => ({
          ...prev,
          plantType: setReq.plant_type || prev.plantType,
          moistureThresholdLow: setReq.moisture_threshold_low || prev.moistureThresholdLow,
          moistureThresholdHigh: setReq.moisture_threshold_high || prev.moistureThresholdHigh,
          rainProbabilityThreshold: setReq.rain_probability_threshold || prev.rainProbabilityThreshold,
          deepSleepInterval: setReq.deep_sleep_interval || prev.deepSleepInterval,
          maxPumpRuntime: setReq.max_pump_runtime || prev.maxPumpRuntime,
          pushNotifications: setReq.push_notifications ?? prev.pushNotifications,
          emailNotifications: setReq.email_notifications ?? prev.emailNotifications
        }));
      }
    } catch (error) {
      console.error("Veri çekme hatası:", error);
      setSensors(prev => ({ ...prev, wifiConnected: false }));
    }
  }, []);

  // ==========================================
  // 3. OTOMATİK VERİ YENİLEME DÖNGÜSÜ
  // ==========================================
  useEffect(() => {
    // Sayfa açıldığında ilk verileri hemen çek
    fetchAllData();
    
    // Sonra her 2.5 saniyede bir arkadan gizlice güncelle
    const interval = setInterval(fetchAllData, 2500); 
    
    // Bileşen kapatılırsa döngüyü temizle
    return () => clearInterval(interval);
  }, [fetchAllData]);

  // ==========================================
  // 4. AKSİYON FONKSİYONLARI (PUMP, AYARLAR VB.)
  // ==========================================

  // Manuel Pompa Açma/Kapatma
  const togglePump = async (turnOn) => {
    // Ekranda hemen tepki versin diye State'i önden güncelliyoruz
    setPumpStatus(turnOn);
    setControlMode(turnOn ? 'manual' : 'automatic');
    setManualStartTime(turnOn ? Date.now() : null);
    
    try {
      await fetch('http://localhost:3001/api/pump/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          action: turnOn ? 'ON' : 'OFF', 
          moistureBefore: sensors.soilMoisture, 
          duration: turnOn ? 0 : ((Date.now() - manualStartTime) / 60000).toFixed(1) 
        })
      });
      // İşlem bitince güncel verileri (geçmiş ve bildirimleri) hemen tekrar çek
      fetchAllData();
    } catch (err) {
      console.error("Pompa API hatası:", err);
    }
  };

  // Ayarları Kaydetme
  const updateSettings = async (newSettings) => {
    setSettings(newSettings);
    try {
      await fetch('http://localhost:3001/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newSettings)
      });
    } catch (err) {
      console.error("Ayarlar API hatası:", err);
    }
  };

  // Tek Bir Bildirimi Okundu İşaretleme
  const markNotificationRead = async (id) => {
    try { 
      await fetch(`http://localhost:3001/api/notifications/${id}/read`, { method: 'PUT' }); 
      fetchAllData(); 
    } catch (err) {
      console.error("Bildirim okuma hatası:", err);
    }
  };

  // Tüm Bildirimleri Okundu İşaretleme
  const markAllNotificationsRead = async () => {
    try { 
      await fetch('http://localhost:3001/api/notifications/read-all', { method: 'PUT' }); 
      fetchAllData(); 
    } catch (err) {
      console.error("Tüm bildirimleri okuma hatası:", err);
    }
  };

  // ==========================================
  // 5. CONTEXT PROVIDER (Tüm Uygulamaya Veri Dağıtımı)
  // ==========================================
  
  // Burada listelenen her şey uygulamanın diğer sayfaları tarafından kullanılabilir
  const value = { 
    sensors, 
    aiDecision, 
    systemHealth, 
    setSystemHealth, 
    pumpStatus, 
    controlMode, 
    manualStartTime, 
    togglePump, 
    settings, 
    updateSettings, 
    notifications, 
    unreadCount, 
    markNotificationRead, 
    markAllNotificationsRead, 
    componentStatus, 
    setComponentStatus, 
    faultLog, 
    setFaultLog 
  }

  return <SystemContext.Provider value={value}>{children}</SystemContext.Provider>
}

// Kolay Kullanım Hook'u
export function useSystem() {
  const context = useContext(SystemContext);
  if (!context) {
    throw new Error('useSystem hooku mutlaka SystemProvider içinde kullanılmalıdır');
  }
  return context;
}