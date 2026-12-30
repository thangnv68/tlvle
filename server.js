const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

// --- CẤU HÌNH ---
const PORT = process.env.PORT || 8080;
const UUID = (process.env.UUID || 'd342d11e-d424-4583-b36e-524ab1f0afa4').replaceAll('-', '').toLowerCase();

// --- BỘ NHỚ LƯU TRỮ THỐNG KÊ (GLOBAL STATS) ---
const stats = {
    startTime: Date.now(),
    totalBytesIn: 0,   // Upload (Client -> Remote Target)
    totalBytesOut: 0,  // Download (Remote Target -> Client)
    activeConnections: 0,
    history: [],
    recentConnections: []
};

// Snapshots để đo tốc độ tức thời (Bytes/giây)
let prevBytesIn = 0;
let prevBytesOut = 0;
let currentSpeedIn = 0;
let currentSpeedOut = 0;

// Cập nhật biểu đồ và tốc độ định kỳ mỗi 2 giây
setInterval(() => {
    currentSpeedIn = Math.max(0, (stats.totalBytesIn - prevBytesIn) / 2);
    currentSpeedOut = Math.max(0, (stats.totalBytesOut - prevBytesOut) / 2);
    prevBytesIn = stats.totalBytesIn;
    prevBytesOut = stats.totalBytesOut;

    stats.history.push({
        time: new Date().toLocaleTimeString(),
        speedIn: currentSpeedIn,
        speedOut: currentSpeedOut,
        totalIn: stats.totalBytesIn,
        totalOut: stats.totalBytesOut
    });

    if (stats.history.length > 20) stats.history.shift();
}, 2000);

// --- HTTP SERVER ---
const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // Route: Trang Dashboard
    if (url.pathname === '/admin-stats' || url.pathname === '/admin') {
        const filePath = path.join(__dirname, 'public', 'admin.html');
        fs.readFile(filePath, 'utf8', (err, data) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                return res.end('Error loading dashboard page');
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
        return;
    }

    // Route: API JSON cho Dashboard
    if (url.pathname === '/api/stats') {
        res.writeHead(200, { 
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        });
        return res.end(JSON.stringify({
            uptime: Math.floor((Date.now() - stats.startTime) / 1000),
            activeConnections: stats.activeConnections,
            totalBytesIn: stats.totalBytesIn,
            totalBytesOut: stats.totalBytesOut,
            speedIn: currentSpeedIn,
            speedOut: currentSpeedOut,
            memory: process.memoryUsage(),
            history: stats.history,
            recent: stats.recentConnections.slice(-6).reverse()
        }));
    }

    // Trang mặc định (Giả trang web thông thường để ngụy trang)
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h1>Welcome to Cloud Edge Gateway</h1><p>Status: All systems operational.</p>');
});

// --- VLESS PROTOCOL OVER WEBSOCKET ---
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
    let remoteSocket = null;
    let isHeaderProcessed = false;
    let sessionRecord = null;

    ws.on('message', (chunk) => {
        // GHI NHẬN LƯU LƯỢNG UPLOAD TỪ CLIENT
        stats.totalBytesIn += chunk.length;
        if (sessionRecord) sessionRecord.upload += chunk.length;

        if (isHeaderProcessed) {
            if (remoteSocket && !remoteSocket.destroyed) {
                remoteSocket.write(chunk);
            }
            return;
        }

        // Giải mã gói tin Header VLESS lần đầu tiên
        // Định dạng Header: [1 byte Ver] [16 bytes UUID] [1 byte Add-on] [...]
        if (chunk.length < 24) return ws.close();

        const clientUUID = chunk.subarray(1, 17).toString('hex');
        if (clientUUID !== UUID) {
            return ws.close(); // UUID không khớp
        }

        let offset = 17;
        const addonLen = chunk[offset++];
        offset += addonLen; // Bỏ qua addons

        const command = chunk[offset++]; // 1: TCP, 2: UDP, 3: MUX
        if (command !== 1) return ws.close(); // Hiện hỗ trợ TCP

        const targetPort = chunk.readUInt16BE(offset);
        offset += 2;

        const addressType = chunk[offset++];
        let targetAddress = '';

        if (addressType === 1) { // IPv4
            targetAddress = chunk.subarray(offset, offset + 4).join('.');
            offset += 4;
        } else if (addressType === 2) { // Tên miền (Domain)
            const domainLen = chunk[offset++];
            targetAddress = chunk.subarray(offset, offset + domainLen).toString();
            offset += domainLen;
        } else if (addressType === 3) { // IPv6
            targetAddress = chunk.subarray(offset, offset + 16).toString('hex').match(/.{1,4}/g).join(':');
            offset += 16;
        } else {
            return ws.close();
        }

        // Kết nối đến Target Server
        remoteSocket = net.connect({ host: targetAddress, port: targetPort }, () => {
            // VLESS Response Header xác nhận: Version 0, Addon Length 0
            if (ws.readyState === ws.OPEN) {
                ws.send(new Uint8Array([chunk[0], 0]));
            }
            stats.activeConnections++;
            
            // Ghi nhận phiên vào bảng Dashboard
            sessionRecord = {
                target: `${targetAddress}:${targetPort}`,
                proto: 'VLESS-WS',
                upload: 0,
                download: 0,
                status: 'Active'
            };
            stats.recentConnections.push(sessionRecord);
            if (stats.recentConnections.length > 20) stats.recentConnections.shift();

            // Gửi dữ liệu còn dư nếu có sau header
            const payload = chunk.subarray(offset);
            if (payload.length > 0) {
                remoteSocket.write(payload);
            }
        });

        // GHI NHẬN LƯU LƯỢNG DOWNLOAD TỪ REMOTE TCP VỀ CLIENT
        remoteSocket.on('data', (remoteData) => {
            stats.totalBytesOut += remoteData.length;
            if (sessionRecord) sessionRecord.download += remoteData.length;
            if (ws.readyState === ws.OPEN) {
                ws.send(remoteData);
            }
        });

        const cleanUp = () => {
            if (remoteSocket && !remoteSocket.destroyed) {
                stats.activeConnections = Math.max(0, stats.activeConnections - 1);
                if (sessionRecord) sessionRecord.status = 'Closed';
                remoteSocket.destroy();
            }
        };

        remoteSocket.on('error', cleanUp);
        remoteSocket.on('close', cleanUp);
        ws.on('close', cleanUp);
        ws.on('error', cleanUp);

        isHeaderProcessed = true;
    });
});

server.listen(PORT, () => {
    console.log(`[INFO] VLESS Server running on port: ${PORT}`);
    console.log(`[INFO] Configured UUID: ${UUID}`);
    console.log(`[INFO] Dashboard URL: http://localhost:${PORT}/admin-stats`);
});