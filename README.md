# Hệ thống tưới cây tự động: Arduino – ESP32 – MQTT – Backend – Frontend

```
arduino_uno/      Code Arduino Uno: DHT11, cảm biến độ ẩm đất, relay máy bơm (I2C slave 0x08)
esp32_s3_mqtt/    Code ESP32-S3 nối broker HiveMQ (sửa secrets.h trước khi nạp)
backend/          Node.js: MQTT + HTTP + WebSocket + SQLite (deploy lên Render)
frontend/         Trang web Dashboard / Setup / Analytics (deploy lên Vercel)
```

## Chạy trên máy
1. Cài Node.js 24 LTS (tối thiểu 22.13).
2. `cd backend && npm install && npm start`
3. Mở http://localhost:3000

## Biến môi trường của backend
| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `PORT` | 3000 | Render tự đặt |
| `MQTT_URL` | mqtt://broker.hivemq.com:1883 | Địa chỉ broker |
| `TOPIC_ROOT` | iot-hoang/esp32 | Phải giống TOPIC_ROOT trong ESP32 |
| `CORS_ORIGIN` | * | Địa chỉ trang Vercel khi deploy |
| `DB_FILE` | tuoicay.db | File SQLite |

Khi đưa frontend lên Vercel: sửa `frontend/config.js` thành địa chỉ backend trên Render.
