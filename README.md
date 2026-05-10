# ☀️ AI-Assisted Solar Smart Irrigation System

An advanced, self-sustaining IoT ecosystem that leverages **Large Language Models (LLMs)** and **Real-time Meteorology** to provide precision agriculture solutions. 

> **CENG318 - Microprocessors Project**  
> **Academic Year:** 2025-2026 Spring  
> **Status:** Production-Ready / Field Tested

---

## 📑 Table of Contents
1. [Team & Responsibilities](#-team--responsibilities)
2. [System Architecture](#-system-architecture)
3. [The AI Decision Engine (Cerebras)](#-the-ai-decision-engine-cerebras)
4. [Safety & Reliability (Shields)](#-safety--reliability-shields)
5. [Technical Stack](#-technical-stack)
6. [API Documentation](#-api-documentation)
7. [Database Schema](#-database-schema)
8. [Hardware Configuration](#-hardware-configuration)
9. [Installation & Deployment](#-installation--deployment)

---

## 👥 Team & Responsibilities

| Member | Role | Key Contributions |
| :--- | :--- | :--- |
| **Şevval Özik** | UI/UX & PWA | React Dashboard design, PWA setup, responsive layout. |
| **Berke Kocakavak**| IoT & Connectivity| **IoT Backbone:** WiFi reliability, Reconnection logic, HTTP/JSON pipeline. |
| **Mehmet Köksal** | AI & Backend | Decision algorithm, Cerebras LLM integration, system logic. |
| **Salih Akoğlu** | Backend & DB | PostgreSQL schema design, Neon Cloud management, API development. |
| **Zeynep Yamaç** | Hardware & Power | Circuit design, Solar charging (TP4056), ESP32 firmware. |
| **Ediz Gün** | Full-Stack Integr. | Frontend-Backend data sync, Auth systems, Real-time state management. |

---

## 🏗 System Architecture

The system operates on a **4-Layer Distributed Architecture**:

1.  **Perception Layer (ESP32):** Captures soil moisture, rain status, and water levels.
2.  **Transport Layer (IoT Backbone):** Encapsulates data into JSON and transmits via **HTTP POST** over WiFi.
3.  **Intelligence Layer (Node.js + Cerebras AI):** 
    *   Fetches real-time Ankara weather from **Open-Meteo**.
    *   Synthesizes sensor data + forecast + plant profiles.
    *   Queries **Llama 3.1-8B** on Cerebras Cloud (~1800 tokens/sec).
4.  **Application Layer (React Dashboard):** Visualizes trends and provides manual control via **PWA**.

---

## 🧠 The AI Decision Engine (Cerebras)

We implemented a **Three-Stage Decision Pipeline** to ensure accuracy and safety:

### Stage 1: Pre-Rules (Hardware Logic)
Before calling the LLM, the system checks hard-coded safety constraints:
- If `water_empty == true` → **ABORT** (Protect pump).
- If `is_raining == true` → **SKIP** (Save water).
- If `soil_moisture > 80%` → **SKIP** (Prevent overwatering).

### Stage 2: LLM Inference (Contextual Intelligence)
The system sends a structured prompt to **Llama 3.1-8B** including:
- **Sensor Readings:** Moisture %, Rain status.
- **Weather Forecast:** 3-hour rain probability, temperature, humidity.
- **Plant Profile:** Target moisture for specific species (e.g., Tomato vs. Cactus).

### Stage 3: Post-Rules (Safety Filter)
The LLM response is validated:
- Irrigation duration is capped (Max 15s in production, 2s in test mode).
- If the AI returns invalid JSON, the system falls back to a **Safe Default** (SKIP).

---

## 🛡 Safety & Reliability (Shields)

Designed for high-availability in rural environments:
- **Shield 1 (Reliability):** ESP32 reconnection logic handles WiFi outages without system hangs.
- **Shield 2 (Flooding Protection):** Manual pump activation has a **5-minute auto-shutdown** timer.
- **Shield 3 (Hardware Protection):** Water level sensor integration prevents pump dry-running, which would lead to motor burnout.

---

## 💻 Technical Stack

- **Frontend:** React 19, Tailwind CSS, Recharts, Vite.
- **Backend:** Node.js, Express.js v5 (REST API).
- **Database:** PostgreSQL (Hosted on Neon Cloud).
- **AI Infrastructure:** Cerebras Cloud (Inference), Open-Meteo (Weather).
- **Communication:** HTTP/REST, JSON, SMTP (Nodemailer).

---

## 📡 API Documentation

### 1. Sensor Data Submission
`POST /api/sensors/data`
- **Payload:**
  ```json
  {
    "soil_moisture": 34,
    "is_raining": false,
    "water_empty": false,
    "battery_level": 98
  }
  ```
- **Response:**
  ```json
  {
    "action": "IRRIGATE",
    "duration_sec": 5,
    "reason": "Soil moisture is below 40% threshold for Tomato."
  }
  ```

---

## 🗄 Database Schema

We use a relational schema to maintain data integrity:
- `sensor_logs`: Time-series data for analysis.
- `irrigation_history`: Tracks water usage and AI performance.
- `system_settings`: Dynamic thresholds for the AI engine.
- `users`: Secure access control for the dashboard.

---

## 🔌 Hardware Configuration

- **MCU:** ESP32 DevKit V1
- **Sensors:** Capacitive Moisture (Analog), Digital Rain, Ultrasonic/Float Water Level.
- **Power:** 6V 1W Solar Panel → TP4056 Charger → 18650 Li-ion → MT3608 Boost Converter (to 5V/9V).
- **Actuator:** 5V Relay + R385 Mini Diaphragm Pump.

---

## 🔧 Installation & Deployment

### 1. Prerequisites
- Node.js v18+
- PostgreSQL Instance
- Cerebras API Key

### 2. Backend Setup
```bash
cd backend
npm install
# Configure .env file
npm start
```

### 3. Frontend Setup
```bash
npm install
npm run dev
```

---
Developed with ❤️ by the CENG318 Team.
