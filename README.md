# Triple Confluence — Close Entry

Bot paper Bitget spot dengan strategi Triple Confluence, dibuat sebagai repo Node.js mandiri seperti `dailybot`.

> **Paper only.** Program ini hanya membaca data publik Bitget dan mencatat posisi virtual. Tidak ada order live yang dikirim ke exchange.

## Perbedaan utama repo ini

Repo ini memakai mode **`close-entry`**:

1. Hanya candle 4 jam yang **sudah tutup** yang dianalisis.
2. Jika candle tertutup terakhir adalah sinyal BUY Triple Confluence, posisi paper dibuka pada **`close[1]` relatif terhadap candle sinyal**, yaitu close candle sebelumnya.
3. Harga pasar saat bot menemukan sinyal dicatat sebagai `marketPriceAtOpen`, tetapi tidak dipakai sebagai harga entry paper.
4. SL, TP1, TP2, dan TP3 mengikuti trade plan dari entry `close[1]`.

Mode ini meniru konvensi trade plan/backtest Space. Karena entry berada di masa lalu relatif terhadap waktu sinyal terkonfirmasi, hasil paper/backtest mode ini bisa lebih optimistis daripada fill pasar yang benar-benar bisa dieksekusi setelah candle tutup.

Repo pembandingnya adalah `triple-confluence-intrabar-entry`, yang membuka posisi saat sinyal pertama muncul di candle berjalan pada harga pasar saat itu.

## Strategi

Sinyal BUY muncul saat tiga engine bullish berada dalam jendela konfluensi 5 candle:

- Cardwell RSI: filter Kalman cepat/lambat di atas Wilder RSI 14.
- Adaptive RSI: cross terhadap rata-rata sinyal Kalman ARSI dan Supertrend yang dihitung pada ARSI.
- Market structure: close menembus swing high terkonfirmasi terakhir dengan pivot 5 candle di tiap sisi.

Parameter bawaan:

- Timeframe: 4 jam
- Pair: NEAR, HYPE, INJ, LINK, PUMP, AERO, ONDO, UNI (semua USDT)
- Spot long-only; sinyal SELL tidak membuka posisi
- Ukuran posisi paper: 100 USDT
- Maksimal satu posisi per pair, maksimal 8 posisi terbuka
- SL: jarak yang lebih ketat antara 1,5 ATR dan swing berlawanan + buffer 0,25 ATR
- TP1/TP2/TP3: 1R/2R/3R
- Setelah TP1 tersentuh, SL naik ke harga entry
- Posisi ditutup pada SL/BE atau TP3
- Fee dan slippage bawaan: 0, agar sebanding dengan backtest Space

## Menjalankan bot

Butuh Node.js 18 atau lebih baru. Tidak ada dependency eksternal.

```bash
node triple_bot.js
```

Dashboard lokal:

```text
http://localhost:3001
```

Scan satu kali lalu keluar:

```bash
node triple_bot.js --once
```

State paper disimpan di `data/state.json` dan tidak ikut ter-commit.

## Backtest

```bash
node triple_backtest.js --bars=600
```

Opsi lain:

```bash
node triple_backtest.js --bars=300 --symbols=NEAR,HYPE,UNI
node triple_backtest.js --bars=600 --json
```

Backtest mode ini:

- entry pada `close[1]` candle sinyal;
- pemeriksaan SL/TP dimulai pada candle sinyal itu sendiri;
- satu posisi per pair;
- TP1 menggeser SL ke entry;
- exit pada SL/BE atau TP3;
- fee/slippage mengikuti `config.json` dan bawaan 0.

## File

- `config.json` — pair, mode entry, ukuran posisi, dan parameter strategi
- `bitget.js` — data publik Bitget spot
- `triple_strategy.js` — engine Triple Confluence
- `triple_bot.js` — bot paper dan dashboard server
- `triple_backtest.js` — backtest
- `dashboard.html` — dashboard lokal
- `notify.js` — notifikasi Telegram opsional dari environment variable

## Notifikasi opsional

```bash
TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=... node triple_bot.js
```

Jangan commit token asli ke GitHub.
