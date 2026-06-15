# Live Poll — Temporary Event Edition

เว็บกิจกรรมสดคล้าย Mentimeter/Slido สำหรับงานชั่วคราว เช่น ปฐมนิเทศ กิจกรรมละลายพฤติกรรม ห้องเรียน หรือเวทีขนาดใหญ่ ผู้เข้าร่วมเปิดลิงก์หรือสแกน QR จากมือถือ ไม่ต้องติดตั้งแอป และ Host เห็นผลรวมแบบเรียลไทม์

เวอร์ชันนี้ออกแบบให้ใช้ได้สองแบบ:

- **Online ชั่วคราว** — deploy บนบริการที่รัน Node.js แล้วให้ผู้เข้าร่วมใช้ 4G/5G หรือ Wi-Fi ใดก็ได้
- **Local/LAN** — รันบนคอมพิวเตอร์ Host และให้ทุกคนอยู่เครือข่ายเดียวกัน

## ความสามารถหลัก

- คำถามแบบ Multiple choice พร้อมกราฟแท่งสด
- คำถามปลายเปิด พร้อม word cloud และคำตอบล่าสุด
- Preset คำถาม 12 ข้อสำหรับกิจกรรมปฐมนิเทศ
- รูปภาพในตัวเลือก พร้อม fallback หากยังไม่ได้ใส่รูปจริง
- PIN สำหรับผู้เข้าร่วม
- **Host key** แยกจาก PIN เพื่อกันคนอื่นเข้าหน้าควบคุมเมื่อเปิดระบบออนไลน์
- คำถามใหม่ล็อกไว้ก่อน Host จึงเป็นคนเปิด/ปิดรับคำตอบ
- รหัสผู้เข้าร่วมแบบไม่ระบุตัวที่คงเดิมเมื่อ reconnect
- คำตอบไม่ถูกลบเมื่อมือถือหลุดหรือเปลี่ยนเครือข่ายชั่วคราว
- ป้องกันการนับคำตอบซ้ำจากผู้เข้าร่วมคนเดิม
- Throttle การส่งผลรวมทุก 200 ms เพื่อลดอาการจอ Host กระตุกเมื่อมีคนตอบพร้อมกัน
- Rate limit ราย socket และจำกัดขนาด payload
- บันทึก Session ลง JSON อัตโนมัติ
- Export CSV สำหรับ Excel และ Export JSON สำหรับวิเคราะห์ต่อ
- Test script ทั้ง functional และ simulated load โดยไม่ต้องติดตั้งไลบรารีทดสอบเพิ่ม

## ติดตั้ง

ต้องใช้ Node.js 18 ขึ้นไป

```bash
npm install
```

ตรวจ syntax:

```bash
npm run check
```

## เริ่มใช้งานแบบ Local

PowerShell:

```powershell
$env:PIN="1234"
$env:HOST_KEY="my-host-key"
$env:EVENT_ID="orientation-2026"
$env:EVENT_TITLE="กิจกรรมปฐมนิเทศนักศึกษาใหม่"
npm start
```

Command Prompt:

```bat
set PIN=1234
set HOST_KEY=my-host-key
set EVENT_ID=orientation-2026
set EVENT_TITLE=กิจกรรมปฐมนิเทศนักศึกษาใหม่
npm start
```

จากนั้นเปิด:

```text
http://localhost:3000/host
```

Terminal จะแสดง:

- URL หน้า Host
- URL ผู้เข้าร่วม
- Join PIN
- Host key
- ตำแหน่งไฟล์ข้อมูล

## ใช้งานแบบ Online ชั่วคราว

Deploy repository นี้บนบริการที่รองรับ Node.js หรือ Docker แล้วตั้ง Environment Variables อย่างน้อย:

```text
PUBLIC_URL=https://ชื่อโดเมนของคุณ
PIN=1234
HOST_KEY=รหัสลับสำหรับผู้ควบคุม
EVENT_ID=orientation-2026
EVENT_TITLE=กิจกรรมปฐมนิเทศนักศึกษาใหม่
PERSIST_DATA=true
```

คำสั่งเริ่มระบบ:

```text
npm start
```

ข้อสำคัญ:

1. ใช้ HTTPS เมื่อเปิดให้คนภายนอกเข้าผ่านอินเทอร์เน็ต
2. อย่าเผยแพร่ `HOST_KEY` บนสไลด์หรือ QR ผู้เข้าร่วม
3. ตรวจสอบว่าผู้ให้บริการเก็บไฟล์ใน `DATA_DIR` ได้นานพอสำหรับช่วงงาน
4. Export CSV/JSON ทันทีหลังงาน ก่อนปิดหรือลบบริการชั่วคราว
5. ถ้าพื้นที่เก็บไฟล์ของผู้ให้บริการเป็น ephemeral ข้อมูลอาจหายเมื่อ redeploy แม้ตัวแอปจะบันทึกไฟล์แล้ว

มี `Dockerfile` ให้ใช้กับบริการที่รองรับ container

## Environment Variables

| ตัวแปร | ค่าเริ่มต้น | ใช้ทำอะไร |
|---|---:|---|
| `PORT` | `3000` | พอร์ตของเซิร์ฟเวอร์ |
| `PUBLIC_URL` | ว่าง | URL ออนไลน์จริงสำหรับ QR เช่น `https://poll.example.com` |
| `PIN` | สุ่ม 4 หลัก | รหัสผู้เข้าร่วม |
| `HOST_KEY` | สุ่ม 8 ตัว | รหัสลับหน้าควบคุม Host |
| `EVENT_ID` | `current-event` | ชื่อไฟล์และรหัสกิจกรรม |
| `EVENT_TITLE` | `Live Poll` | ชื่อกิจกรรมที่แสดงบนหน้าจอ |
| `DATA_DIR` | `./data` | โฟลเดอร์เก็บ Session |
| `PERSIST_DATA` | `true` | ตั้ง `false` เพื่อไม่เขียนไฟล์ |
| `RESULTS_THROTTLE_MS` | `200` | ความถี่สูงสุดในการส่งผลรวมไป Host |
| `MAX_HTTP_BUFFER_SIZE` | `32768` | ขนาด payload สูงสุดของ Socket.IO |
| `MAX_OPEN_LENGTH` | `240` | จำนวนอักษรสูงสุดของคำตอบเปิด |
| `ALLOW_ANSWER_CHANGES` | `false` | อนุญาตให้คนเดิมเปลี่ยนคำตอบหรือไม่ |
| `HOST_IP` | ว่าง | บังคับ IP สำหรับ LAN เมื่อเครื่องมีหลาย network adapter |

ดูตัวอย่างใน `.env.example` แต่ตัวแอปไม่ได้อ่าน `.env` เอง ต้องตั้งค่าผ่านระบบ deployment หรือ shell

## ข้อมูลและ Export

ระบบบันทึกข้อมูลลง:

```text
data/<EVENT_ID>.json
```

ข้อมูลประกอบด้วย:

- รหัสกิจกรรมและเวลาที่เริ่ม
- รายการคำถามและเฉลย
- รหัสผู้ตอบแบบ pseudonymous
- ชื่อเล่น ถ้าผู้ตอบกรอก
- คำตอบ เวลาแรกที่ตอบ และเวลาแก้ไขล่าสุด

หน้า Host ดาวน์โหลดได้สองแบบ:

- **CSV** — เหมาะกับ Excel, Power BI, Python และ R
- **JSON** — เก็บโครงสร้างกิจกรรมและคำตอบครบ

คำถามปลายเปิดบนจอ Host แสดง 100 คำตอบล่าสุดเพื่อลด payload แต่ไฟล์ Export เก็บครบทั้งหมด

## รูปเจ้าหน้าที่

วางรูปจริงไว้ที่:

```text
public/images/staff-baibua.jpg
public/images/staff-pam.jpg
```

ถ้าไฟล์ยังไม่มี ระบบจะแสดง placeholder แทน จึงไม่เกิดไอคอนรูปเสีย

## การรองรับ 300+ คน

โค้ดลดภาระจาก burst ของคำตอบด้วย:

- รวมการอัปเดตผลก่อน broadcast ทุก 200 ms
- นับคำตอบด้วยรหัสผู้เข้าร่วม ไม่ใช้ socket ID
- ไม่ลบคำตอบเมื่อ disconnect
- จำกัด rate ราย socket
- จำกัด payload
- ส่งคำตอบเปิดล่าสุดเพียง 100 รายการขึ้นจอ แต่คำนวณ word cloud และ Export จากข้อมูลทั้งหมด

อย่างไรก็ตาม “รองรับ 300 คน” ต้องยืนยันบน hosting plan และเครือข่ายจริงด้วย ไม่ควรอ้างจาก functional test เพียงอย่างเดียว

### Functional test

```bash
npm run test:functional
```

ทดสอบการป้องกัน Host, PIN, lock/unlock, การซ่อนเฉลย, reconnect, ป้องกันคำตอบซ้ำ, reset และ Export

### Load test จำลอง 300 คน

```bash
npm run test:load
```

ปรับจำนวนและ concurrency ได้:

PowerShell:

```powershell
$env:CLIENTS="400"
$env:CONCURRENCY="40"
npm run test:load
```

Test จะเปิดเซิร์ฟเวอร์แยก, สร้าง Engine.IO/Socket.IO polling sessions, ให้ผู้เข้าร่วม join และตอบพร้อมกัน แล้วรายงาน:

- เวลาที่ใช้เชื่อมต่อ
- connections ต่อวินาที
- เวลาที่ใช้รับคำตอบทั้งหมด
- answers ต่อวินาที
- จำนวนคำตอบสุดท้าย

ควรรันทดสอบบนเครื่องหรือ hosting plan เดียวกับวันงาน และทดสอบเผื่อเป้าหมายจริง เช่น 400–500 clients สำหรับงาน 300 คน

## ความปลอดภัยและความเป็นส่วนตัว

- Host events ทุกประเภทตรวจ Host key ฝั่ง server
- API config, preset และ export ต้องมี Host key
- ผู้เข้าร่วมเห็นคำถามแต่ไม่เห็น `correctIndex`
- ไม่เก็บรหัสนักศึกษาโดยอัตโนมัติ
- ชื่อเล่นเป็นตัวเลือก
- Client ID เป็นรหัสสุ่มใน browser ใช้ป้องกันการตอบซ้ำ ไม่ใช่การยืนยันตัวบุคคล
- หากต้องเก็บรหัสนักศึกษาหรือเชื่อมข้อมูลรายบุคคล ต้องเพิ่มข้อความชี้แจงวัตถุประสงค์และระยะเวลาเก็บข้อมูลก่อนใช้งานจริง

## Workflow วันงาน

1. เปิดบริการและตรวจ `/api/health`
2. Host เข้า `/host` และกรอก Host key
3. ฉาย QR + PIN
4. รอให้จำนวนออนไลน์ขึ้นตามจริง
5. ส่งคำถาม ซึ่งจะล็อกไว้ก่อน
6. กด “เปิดให้ตอบ” เมื่อพร้อม
7. ปิดรับคำตอบก่อนเฉลยหรืออภิปราย
8. หลังจบ ดาวน์โหลด CSV และ JSON
9. ตรวจไฟล์ Export ก่อนปิดบริการ
10. ลบ deployment และข้อมูลเมื่อพ้นระยะเวลาที่กำหนด

## สิ่งที่ยังไม่รวมในรุ่นนี้

- ระบบ moderation คำตอบเปิดก่อนขึ้นจอ
- Ranking / quiz leaderboard
- Scale, ranking, Q&A upvote และ slide mode
- ฐานข้อมูลภายนอก เช่น PostgreSQL
- Multi-instance scaling ผ่าน Redis adapter

สิ่งเหล่านี้ควรเป็น Phase ถัดไปหลังทดสอบฐานระบบ 300+ คนบน hosting จริงแล้ว
