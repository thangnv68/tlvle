// --- BỘ NHỚ LƯU TRỮ VÀ TÍNH DUNG LƯỢNG (PHÂN TẦNG THÔNG MINH) ---
const DATA_DIR = path.join(__dirname, 'data');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

let stats = {
    startTime: Date.now(),
    totalBytesIn: 0,
    totalBytesOut: 0,
    daily: {},    // Giữ chi tiết tối đa 90 ngày gần nhất: { "2025-05-20": { in: 0, out: 0 } }
    monthly: {},  // Lưu tổng hợp các tháng cũ vĩnh viễn: { "2024-01": { in: 0, out: 0 } }
    activeConnections: 0,
    history: [],
    recentConnections: []
};

// Đọc file cũ nếu có
if (fs.existsSync(STATS_FILE)) {
    try {
        const raw = fs.readFileSync(STATS_FILE, 'utf8');
        const loaded = JSON.parse(raw);
        stats.totalBytesIn = loaded.totalBytesIn || 0;
        stats.totalBytesOut = loaded.totalBytesOut || 0;
        stats.daily = loaded.daily || {};
        stats.monthly = loaded.monthly || {};
    } catch (e) {
        console.error('[STORAGE] Lỗi đọc stats.json:', e.message);
    }
}

// Hàm dọn dẹp dữ liệu cũ (Chạy mỗi 24 giờ một lần)
function pruneOldStats() {
    const days = Object.keys(stats.daily).sort(); // Sắp xếp theo ngày tăng dần
    const RETENTION_DAYS = 90; // Chỉ giữ tối đa 90 ngày gần nhất

    if (days.length > RETENTION_DAYS) {
        const daysToArchive = days.slice(0, days.length - RETENTION_DAYS);
        daysToArchive.forEach(day => {
            const monthKey = day.slice(0, 7); // Lấy "YYYY-MM"
            if (!stats.monthly[monthKey]) {
                stats.monthly[monthKey] = { in: 0, out: 0 };
            }
            // Gộp dung lượng ngày cũ vào tháng
            stats.monthly[monthKey].in += stats.daily[day].in;
            stats.monthly[monthKey].out += stats.daily[day].out;

            // Xóa ngày cũ khỏi danh sách chi tiết
            delete stats.daily[day];
        });
        console.log(`[STORAGE] Đã gộp và dọn dẹp ${daysToArchive.length} ngày cũ vào mục thống kê tháng.`);
    }
}

// Lưu file mỗi 15 giây và kiểm tra dọn dẹp
setInterval(() => {
    try {
        pruneOldStats();
        fs.writeFileSync(STATS_FILE, JSON.stringify({
            totalBytesIn: stats.totalBytesIn,
            totalBytesOut: stats.totalBytesOut,
            daily: stats.daily,
            monthly: stats.monthly
        }, null, 2));
    } catch (e) {
        console.error('[STORAGE] Lỗi ghi file stats:', e.message);
    }
}, 15000);