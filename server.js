// === ИМПОРТЫ ===
const cron = require('node-cron');
const express = require('express');
const path = require('path');
const fs = require('fs');
const axios = require('axios');
const { google } = require('googleapis');
const https = require('https');
const admin = require('firebase-admin');
const { format, subDays } = require('date-fns');
const WebSocket = require('ws');
const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));

// === FIREBASE ===
const serviceAccount = require('./firebase-service-account.json');
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();

// === ПАРАМЕТРЫ ===
const API_TOKEN = 'eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjUwOTA0djEiLCJ0eXAiOiJKV1QifQ.eyJlbnQiOjEsImV4cCI6MTc3MzE5MjgxNiwiaWQiOiIwMTk5MmVhZS05MzUzLTc0OGMtOWJhNy0yMGFmZGZjN2IxZTciLCJpaWQiOjQ3MzU0MzAwLCJvaWQiOjQzMjU2LCJzIjoxMDczNzQxOTMyLCJzaWQiOiJiM2FlN2I3Zi0wZTVkLTU4ZGYtOWM5OS04YTliMTIzNTlmMmIiLCJ0IjpmYWxzZSwidWlkIjo0NzM1NDMwMH0.5w1VoMFuz9pBxwlXS_rLK4wBqN_dgbxiHH54mx7cd2xNBvkV8ZaBTg6c2Y7W9ajvNnQXKJ8-YjFS5_Fu6lcvPg';
const STORAGE_API_TOKEN = 'eyJhbGciOiJFUzI1NiIsImtpZCI6IjIwMjUwOTA0djEiLCJ0eXAiOiJKV1QifQ.eyJlbnQiOjEsImV4cCI6MTc3MzE5MjgxNiwiaWQiOiIwMTk5MmVhZS05MzUzLTc0OGMtOWJhNy0yMGFmZGZjN2IxZTciLCJpaWQiOjQ3MzU0MzAwLCJvaWQiOjQzMjU2LCJzIjoxMDczNzQxOTMyLCJzaWQiOiJiM2FlN2I3Zi0wZTVkLTU4ZGYtOWM5OS04YTliMTIzNTlmMmIiLCJ0IjpmYWxzZSwidWlkIjo0NzM1NDMwMH0.5w1VoMFuz9pBxwlXS_rLK4wBqN_dgbxiHH54mx7cd2xNBvkV8ZaBTg6c2Y7W9ajvNnQXKJ8-YjFS5_Fu6lcvPg';
const SPREADSHEET_ID = '1ucvrnXqagDwZDvfqM1oquBND2gRVFIezA_tKEAvegI4';
const RANGE = 'Лист1!A1:I300';
const CREDENTIALS_PATH = path.join(__dirname, 'token.json');

// === SERVER SETUP ===
const app = express();
app.use(express.json({ limit: '10mb' }));
const server = require('http').createServer(app);
const wss = new WebSocket.Server({ server });

// Статика
app.use(express.static(path.join(__dirname, 'public')));

// При подключении клиента
wss.on('connection', (ws) => {
  ws.on('message', async (message) => {
    const payload = JSON.parse(message);
if (payload.action === 'start') {
  const { date } = payload;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    ws.send('❌ Неверный формат даты!');
    return;
  }
  try {
    await processDate(ws, date);
    ws.send('✅ Всё готово!');
  } catch (err) {
    console.error(err);
    ws.send(`❌ Ошибка: ${err.message}`);
  }
} else if (payload.action === 'start-range') {
  const { dateFrom, dateTo } = payload;
  if (!dateFrom || !dateTo) {
    ws.send('❌ Укажите обе даты!');
    return;
  }
  try {
    const dates = getDateRange(dateFrom, dateTo);
    for (const date of dates) {
      ws.send(`▶️ Обработка ${date}...`);
      await processDate(ws, date);
    }
    ws.send('✅ Обработка всех дат завершена!');
  } catch (err) {
    console.error(err);
    ws.send(`❌ Ошибка: ${err.message}`);
  }
}
}); 
});  

function send(ws, text) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(text);
  } else {
    console.log(text);  // выводим в консоль, если ws нет
  }
}


// === ЛОГИКА ===

function getLastWeekDates(baseDate) {
  const inputDate = new Date(baseDate);
  const day = inputDate.getDay();
  const diffToMonday = day === 0 ? 6 : day - 1;
  const lastMonday = new Date(inputDate);
  lastMonday.setDate(inputDate.getDate() - diffToMonday - 7);
  const lastSunday = new Date(lastMonday);
  lastSunday.setDate(lastMonday.getDate() + 6);
  const formatDate = (date) => date.toISOString().split('T')[0];
  return { dateFrom: formatDate(lastMonday), dateTo: formatDate(lastSunday) };
}

function safeNumber(value) {
  if (typeof value === 'string') value = value.replace(',', '.');
  return value !== undefined && value !== null && value !== '' ? Number(value) : 0;
}

function safeDivide(a, b) {
  return (b && a !== undefined && a !== null) ? (a / b).toFixed(4) : 0;
}

async function safeRequest(config, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await axios(config);
    } catch (error) {
      if (error.response?.status === 429) {
        const retryAfter = parseInt(error.response.headers['x-ratelimit-retry'] || '30', 10);
        console.warn(`⚠️ Превышен лимит. Ждём ${retryAfter} сек (попытка ${attempt})`);
        await new Promise(r => setTimeout(r, retryAfter * 1000));
      } else if (error.code === 'ECONNRESET') {
        console.warn(`⚠️ ECONNRESET. Повтор через 10 сек (попытка ${attempt})`);
        await new Promise(r => setTimeout(r, 10000));
      } else {
        throw error;
      }
    }
  }
  throw new Error('❌ Ошибка: не удалось выполнить запрос после нескольких попыток.');
}


function groupStorageData(data) {
  const grouped = {};
  data.forEach(item => {
    const id = item.nmId;
    if (!grouped[id]) grouped[id] = { warehousePrice: 0, barcodesCount: 0 };
    grouped[id].warehousePrice += item.warehousePrice;
    grouped[id].barcodesCount += item.barcodesCount;
  });
  return grouped;
}

// 🔧 Глобальная функция для экспорта в Google Таблицу
async function exportToGoogleSheets(data) {
  const auth = new google.auth.GoogleAuth({
    credentials: require('./token.json'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets']
  });

  const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });

  if (!data.length) return;

  const headers = Object.keys(data[0]);
  const values = [headers, ...data.map(row => headers.map(h => formatCellValue(h, row[h] ?? '')))];

  await sheets.spreadsheets.values.clear({
    spreadsheetId: '1hHAWuPcDW6fCJkVJFfvm-sczNpyD57rOU-fqNf2gDx4',
    range: 'Лист1!A:Z'
  });

  await sheets.spreadsheets.values.update({
    spreadsheetId: '1hHAWuPcDW6fCJkVJFfvm-sczNpyD57rOU-fqNf2gDx4',
    range: 'Лист1!A1',
    valueInputOption: 'USER_ENTERED',
    requestBody: { values }
  });
}

async function exportAllReportsToGoogleSheets() {
  const reportsSnapshot = await db.collection('reports').listDocuments();
  reportsSnapshot.sort((a, b) => b.id.localeCompare(a.id, 'ru-RU'));

  const all = [];

  for (const reportDoc of reportsSnapshot) {
    const snapshot = await reportDoc.collection('products').get();
    snapshot.forEach(doc => all.push(doc.data()));
  }

  await exportToGoogleSheets(all);
}


// 🔧 Функция для форматирования значений в таблице

function formatCellValue(key, value) {
  const keyLower = key.toLowerCase();
  const percentKeys = ['ctr', 'скидка wb по всем заказам'];

  // ✅ если пустое значение, null, undefined или NaN — вернуть 0
  if (value === '' || value === null || typeof value === 'undefined') return 0;
  if (typeof value === 'number' && isNaN(value)) return 0;

  // ✅ если поле процентное
  if (percentKeys.includes(keyLower)) {
    const num = typeof value === 'number' ? value : parseFloat(String(value).replace(',', '.'));
    if (!isNaN(num)) return `${num.toFixed(2).replace('.', ',')}%`;
    return '0%';
  }

  // ✅ если дробное число
  if (typeof value === 'number' && !Number.isInteger(value)) {
    return value.toFixed(2).replace('.', ',');
  }

  // ✅ если строка вида '12.34'
  if (typeof value === 'string' && /^\d+\.\d+$/.test(value)) {
    return value.replace('.', ',');
  }

  return value;
}



app.post('/export-to-sheets', async (req, res) => {
    try {
      const { data } = req.body;
      if (!Array.isArray(data) || data.length === 0) {
        return res.status(400).json({ success: false, message: 'Нет данных для выгрузки' });
      }
  
      const auth = new google.auth.GoogleAuth({
        credentials: require('./token.json'),
        scopes: ['https://www.googleapis.com/auth/spreadsheets']
      });
  
      const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });
  
      // Заголовки из ключей первой строки
      const headers = Object.keys(data[0]);
      const values = [headers, ...data.map(row => headers.map(h => formatCellValue(h, row[h] ?? '')))];


  
      // Стереть старые данные
      await sheets.spreadsheets.values.clear({
        spreadsheetId: '1hHAWuPcDW6fCJkVJFfvm-sczNpyD57rOU-fqNf2gDx4',
        range: 'Лист1!A:Z'
      });
  
      // Записать новые
      await sheets.spreadsheets.values.update({
        spreadsheetId: '1hHAWuPcDW6fCJkVJFfvm-sczNpyD57rOU-fqNf2gDx4',
        range: 'Лист1!A1',
        valueInputOption: 'USER_ENTERED',
        requestBody: { values }
      });
  
      res.json({ success: true });
    } catch (err) {
      console.error('Ошибка экспорта:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  });
  
  app.post('/export-to-sheets-all', async (req, res) => {
    try {
      const reportsSnapshot = await db.collection('reports').listDocuments();
      reportsSnapshot.sort((a, b) => b.id.localeCompare(a.id, 'ru-RU'));

      const all = [];
  
      for (const reportDoc of reportsSnapshot) {
        const snapshot = await reportDoc.collection('products').get();
        snapshot.forEach(doc => all.push(doc.data()));
      }
  
      await exportToGoogleSheets(all); // твоя функция
      res.json({ success: true });
    } catch (err) {
      console.error('Ошибка экспорта:', err);
      res.status(500).json({ success: false, message: err.message });
    }
  });
  
  async function fetchATBStats(nmIDs, date, maxRetries = 3) {
    const url = 'https://seller-analytics-api.wildberries.ru/api/v2/nm-report/detail/history';
  
    // 🔒 Защита от пустого входа
    if (!Array.isArray(nmIDs) || nmIDs.length === 0) {
      console.warn('⚠️ fetchATBStats: Пустой список nmIDs');
      return {};
    }
  
    const body = {
      nmIDs: nmIDs.map(id => parseInt(id)).filter(Boolean),
      period: { begin: date, end: date },
      timezone: 'Europe/Moscow'
    };
  
    let attempt = 0;
    while (attempt < maxRetries) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': API_TOKEN
          },
          body: JSON.stringify(body)
        });
  
        // Серверная ошибка
        if (!response.ok) {
          const errorText = await response.text();
          console.warn(`⚠️ ATB ошибка (${response.status}): ${errorText}`);
          attempt++;
  
          // Повторить только при 500+ ошибках
          if (response.status >= 500) {
            await new Promise(resolve => setTimeout(resolve, 30000 * attempt));
            continue;
          } else {
            break; // Не повторяем на 400 ошибках
          }
        }
  
        const json = await response.json();
  
        if (json.error) {
          console.error('❌ ATB: ошибка в ответе WB:', json.errorText || 'Неизвестная ошибка');
          return {};
        }
  
        const result = {};
        for (const entry of json.data || []) {
          const atb = entry?.history?.[0]?.addToCartCount ?? 0;
          result[entry.nmID] = atb;
        }
  
        return result;
  
      } catch (err) {
        attempt++;
        console.error(`❌ Исключение при fetchATBStats (попытка ${attempt}):`, err.message);
        await new Promise(resolve => setTimeout(resolve, 2000 * attempt));
      }
    }
  
    console.error('❌ fetchATBStats: Не удалось получить данные после нескольких попыток');
    return {};
  }
  
  
  

async function fetchStorage(dateInput) {
  const dateFrom = format(subDays(new Date(dateInput), 8), 'yyyy-MM-dd');
  const taskUrl = `https://seller-analytics-api.wildberries.ru/api/v1/paid_storage?dateFrom=${dateFrom}&dateTo=${dateFrom}`;
  const taskRes = await fetch(taskUrl, { headers: { 'Authorization': STORAGE_API_TOKEN } });
  const taskJson = await taskRes.json();
  if (!taskJson.data || !taskJson.data.taskId) {
    throw new Error('❌ taskId не получен.');
  }
  const taskId = taskJson.data.taskId;
  await new Promise(r => setTimeout(r, 60000));
  const dataUrl = `https://seller-analytics-api.wildberries.ru/api/v1/paid_storage/tasks/${taskId}/download`;
  const res = await fetch(dataUrl, { headers: { 'Authorization': STORAGE_API_TOKEN } });
  return await res.json();
}

async function fetchCampaigns(type) {
  const url = `https://advert-api.wildberries.ru/adv/v1/promotion/adverts?type=${type}`;
  const res = await axios.post(url, null, { headers: { 'Authorization': `Bearer ${API_TOKEN}` } });
  return res.data || [];
}

async function fetchFullStats(campaigns, dateString) {
    const payload = campaigns.map(c => ({ id: Number(c.advertId), dates: [dateString] }));
    const results = [];
  
    for (let i = 0; i < payload.length; i += 100) {
      const chunk = payload.slice(i, i + 100);
  
      let attempt = 0;
      let success = false;
      let data;
  
      while (attempt < 6 && !success) {
        try {
          const res = await fetch('https://advert-api.wildberries.ru/adv/v2/fullstats', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${API_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(chunk)
          });
  
          if (res.status === 429) {
            attempt++;
            console.warn(`⏳ 429 Too Many Requests. Повтор ${attempt}/6 через 15 секунды...`);
            await new Promise(resolve => setTimeout(resolve, 15000));
            continue;
          }
  
          data = await res.json();
          if (Array.isArray(data)) {
            results.push(...data);
          } else {
            console.error('❌ Ошибка ответа в fetchFullStats:', data);
          }
  
          success = true;
  
        } catch (err) {
          console.error(`❌ Ошибка запроса fetchFullStats (попытка ${attempt + 1}):`, err.message);
          attempt++;
          await new Promise(resolve => setTimeout(resolve, 3000));
        }
      }
  
      if (!success) {
        console.error(`❌ Не удалось получить статистику после 3 попыток для кампаний ${chunk.map(c => c.id).join(', ')}`);
      }
    }
  
    return results;
  }
  

function extractAdvData(stats) {
  const rows = [];
  stats.forEach(ad => {
    ad.days.forEach(day => {
      day.apps.forEach(app => {
        app.nm.forEach(product => {
          rows.push({
            advertId: ad.advertId,
            type: ad.type,
            nmId: product.nmId,
            views: ad.views,
            clicks: ad.clicks,
            ctr: ad.ctr,
            cpc: ad.cpc,
            sum: ad.sum,
            atbs: ad.atbs,
            orders: ad.orders,
            cr: ad.cr,
            shks: ad.shks,
            sum_price: ad.sum_price,
            date: day.date,
            name: product.name
          });
        });
      });
    });
  });
  return rows;
}

async function fetchOrders(dateFrom) {
  const url = `https://statistics-api.wildberries.ru/api/v1/supplier/orders?dateFrom=${dateFrom}&flag=1`;
  return (await axios.get(url, { headers: { 'Authorization': `Bearer ${API_TOKEN}` } })).data;
}

function formatCellValue(key, value) {
    const keyLower = key.toLowerCase();
    const percentKeys = ['ctr', 'скидка wb по всем заказам'];
  
    if (percentKeys.includes(keyLower)) {
      const num = typeof value === 'number' ? value : parseFloat(String(value).replace(',', '.'));
      if (!isNaN(num)) return `${num.toString().replace('.', ',')}%`;
      return value;
    }
  
    if (typeof value === 'number' && !Number.isInteger(value)) {
      return value.toString().replace('.', ',');
    }
  
    if (typeof value === 'string' && /^\d+\.\d+$/.test(value)) {
      return value.replace('.', ',');
    }
  
    return value;
  }
  
  
  

  async function fetchSales(date) {
    const url = `https://statistics-api.wildberries.ru/api/v1/supplier/sales?dateFrom=${date}&flag=1`;
  
    const config = {
      method: 'get',
      url,
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        Accept: 'application/json'
      }
    };
  
    try {
      const response = await safeRequest(config);
      const data = response.data;
  
      // здесь можешь оставить свою логику обработки `data`
      console.log(`📦 Данных по продажам за ${date}: ${data.length}`);
      return data;
    } catch (err) {
      console.error(`❌ Ошибка при получении sales за ${date}:`, err.message);
      return [];
    }
  }
  
  

async function fetchCostPrice() {
  const credentials = require(CREDENTIALS_PATH);
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
  const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SPREADSHEET_ID, range: RANGE });
  return res.data.values.map(r => ({ АртикулВБ: r[3], Себестоимость: r[6] }));
}

async function fetchLogistics(dateFrom, dateTo) {
  let rrdid = 0;
  const limit = 100000;
  let hasMoreData = true;
  let rawData = [];

  const fetchData = (url) => new Promise((resolve, reject) => {
    const options = { headers: { 'Authorization': API_TOKEN } };
    https.get(url, options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    }).on('error', (e) => reject(e));
  });

  while (hasMoreData) {
    const url = `https://statistics-api.wildberries.ru/api/v5/supplier/reportDetailByPeriod?dateFrom=${dateFrom}&dateTo=${dateTo}&limit=${limit}&rrdid=${rrdid}`;
    const data = await fetchData(url);
    if (!Array.isArray(data)) break;
    if (data.length > 0) {
      rawData = rawData.concat(data);
      rrdid = data[data.length - 1].rrdid;
    } else {
      hasMoreData = false;
    }
  }

  const result = {};
  rawData.forEach(row => {
    const article = row['nm_id'];
    if (!result[article]) result[article] = { delivery_amount: 0, return_amount: 0, delivery_rub: 0 };
    result[article].delivery_amount += parseFloat(row['delivery_amount']) || 0;
    result[article].return_amount += parseFloat(row['return_amount']) || 0;
    result[article].delivery_rub += parseFloat(row['delivery_rub']) || 0;
  });

  return result;
}

function splitAdvDataByType(data) {
  const result = {};
  data.forEach(item => {
    const nmId = item.nmId;
    const type = item.type === 9 ? 'card' : 'search'; // 9 — поиск, 8 — Арк

    if (!result[nmId]) result[nmId] = { search: {}, card: {} };
    result[nmId][type] = {
      views: safeNumber(item.views),
      clicks: safeNumber(item.clicks),
      atbs: safeNumber(item.atbs),
      orders: safeNumber(item.orders),
      sum: safeNumber(item.sum),
    };
  });
  return result;
}

function getDateRange(start, end) {
  const result = [];
  let current = new Date(start);
  const to = new Date(end);
  while (current <= to) {
    result.push(current.toISOString().split('T')[0]);
    current.setDate(current.getDate() + 1);
  }
  return result;
}

// === Основная обработка даты ===
async function processDate(ws, inputDate) {
  const { dateFrom, dateTo } = getLastWeekDates(inputDate); // логистика за прошлую неделю
  const oneDay = inputDate;

  send(ws, '⏳ Получение данных...');

  let [c8, c9, ordersRaw, sales, costPrices, logisticsRaw, storageRaw] = await Promise.all([
    fetchCampaigns(8), fetchCampaigns(9),
    fetchOrders(oneDay), fetchSales(oneDay),
    fetchCostPrice(), fetchLogistics(dateFrom, dateTo), fetchStorage(oneDay)
  ]);
  console.log(`🔍 Кампаний: Арк = ${c8.length}, поиск = ${c9.length}`);

  // ✅ собираем все артикулы без ограничения
  const allNmIDs = [
    ...new Set([
      ...ordersRaw.map(o => o.nmId),
      ...sales.map(s => s.nmId)
    ])
  ];
  
  const atbRaw = {};
  for (let i = 0; i < allNmIDs.length; i += 20) {
    const chunk = allNmIDs.slice(i, i + 20).filter(Boolean);
    let success = false;
    let attempts = 0;
  
    while (!success && attempts < 5) {
      try {
        console.log(`📤 ATB-запрос: Чанк ${i / 20 + 1} / ${Math.ceil(allNmIDs.length / 20)}, попытка ${attempts + 1}`);
        const chunkData = await fetchATBStats(chunk, oneDay);
        Object.assign(atbRaw, chunkData);
        success = true;
      } catch (err) {
        attempts++;
        console.warn(`⚠️ Ошибка ATB (попытка ${attempts}): ${err.message}`);
        const waitTime = err.message.includes('429') ? 60000 : 10000;
        console.log(`⏳ Ожидание ${waitTime / 1000} сек перед следующей попыткой...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      }
    }
  
    console.log(`🕒 Пауза 21 сек перед следующим чанком...`);
    await new Promise(resolve => setTimeout(resolve, 21000));
  }
  
  console.log(`📦 Суммарно получено ATB для ${Object.keys(atbRaw).length} артикулов`);
  

  // фильтрация по дате
  ordersRaw = ordersRaw.filter(item => item.date?.slice(0, 10) === inputDate);
  sales = sales.filter(item => item.date?.slice(0, 10) === inputDate);

  send(ws, '⏳ Обработка рекламных данных...');
  const campaigns = [...c8, ...c9].filter(c => c.status !== 7);
  const advStats = await fetchFullStats(campaigns, inputDate);

  const campaignMap = {};
  campaigns.forEach(c => {
    campaignMap[c.advertId] = c.type;
  });
  advStats.forEach(ad => {
    ad.type = campaignMap[ad.advertId];
  });

  console.log(`📊 Статистика кампаний: всего = ${advStats.length}`);
  const typeCounts = advStats.reduce((acc, ad) => {
    acc[ad.type] = (acc[ad.type] || 0) + 1;
    return acc;
  }, {});
  console.log('📊 Типы в advStats:', typeCounts);

  const advData = extractAdvData(advStats);
  const cardCount = advData.filter(item => item.type === 9).length;
  console.log(`🟪 В extractAdvData карточек найдено: ${cardCount}`);

  const advSplit = splitAdvDataByType(advData);
  const someCard = Object.values(advSplit).find(x => x.card?.views > 0 || x.card?.sum > 0);
  console.log('🟪 Пример записи с карточкой:', someCard);

  const storageData = groupStorageData(storageRaw);

  send(ws, '⏳ Формирование базы для записи...');
  const all = {};

  ordersRaw.forEach(item => {
    all[item.nmId] ??= {};
    if (!all[item.nmId].order) all[item.nmId].order = { count: 0, priceWithDisc: 0, finishedPrice: 0, spp: 0 };
    all[item.nmId].order.count++;
    all[item.nmId].order.priceWithDisc += item.priceWithDisc;
    all[item.nmId].order.finishedPrice += item.finishedPrice;
    all[item.nmId].order.spp += item.spp;
    all[item.nmId].order.date = item.date;
  });

  sales.forEach(item => {
    all[item.nmId] ??= {};
    if (!all[item.nmId].sale) all[item.nmId].sale = { quantity: 0, finishedPrice: 0, forPay: 0, priceWithDisc: 0 };
    all[item.nmId].sale.quantity++;
    all[item.nmId].sale.finishedPrice += item.finishedPrice || 0;
    all[item.nmId].sale.forPay += item.forPay || 0;
    all[item.nmId].sale.priceWithDisc += item.priceWithDisc || 0;
  });

  costPrices.forEach(item => {
    all[item.АртикулВБ] ??= {};
    all[item.АртикулВБ].cost = item;
  });

  Object.entries(logisticsRaw).forEach(([nmId, logist]) => {
    all[nmId] ??= {};
    all[nmId].logist = logist;
  });

  const batch = db.batch();
  const reportDateRef = db.collection('reports').doc(inputDate);

  for (const nmId in all) {
    const { order = {}, sale = {}, cost = {}, logist = {} } = all[nmId];
    const storage = storageData[nmId] || { warehousePrice: 0, barcodesCount: 0 };
    const adv = {
      search: {
        sum: 0, views: 0, clicks: 0, atbs: 0, orders: 0,
        ...(advSplit[nmId]?.search || {})
      },
      card: {
        sum: 0, views: 0, clicks: 0, atbs: 0, orders: 0,
        ...(advSplit[nmId]?.card || {})
      }
    };

    const atbByArticle = atbRaw[nmId] ?? 0;
    const views = safeNumber(adv.views);
    const clicks = safeNumber(adv.clicks);
    const ctr = views ? ((clicks / views) * 100).toFixed(1) : '';
    const cpc = clicks ? (safeNumber(adv.sum) / clicks).toFixed(2) : '';
    const adCost = safeNumber(adv.search.sum) + safeNumber(adv.card.sum);

    const storageCost = storage.warehousePrice || 0;
    const quantity = safeNumber(sale.quantity);
    const finishedPrice = safeNumber(sale.finishedPrice);
    const forPay = safeNumber(sale.forPay);
    const commission = finishedPrice - forPay;
    const baseCost = safeNumber(cost.Себестоимость);

    let deliveryRub = 0;
    if (
      logist &&
      logist.delivery_amount - logist.return_amount > 0 &&
      quantity > 0
    ) {
      const deliveryPerUnit = logist.delivery_rub / (logist.delivery_amount - logist.return_amount);
      deliveryRub = quantity * deliveryPerUnit;
    }

    const calculatedCost = baseCost * quantity;
    const margin = finishedPrice - commission - deliveryRub - storageCost;
    const profit = margin - adCost;
    const commissionPercent = sale.priceWithDisc
      ? ((commission / sale.priceWithDisc) * 100).toFixed(1) + '%'
      : '';

    const orderCount = safeNumber(order.count);
    const saleQuantity = quantity;

    if (orderCount === 0 && saleQuantity === 0) continue;

    const docRef = reportDateRef.collection('products').doc(String(nmId));

    batch.set(docRef, {
      "Артикул": nmId,
      "Дата": inputDate,
      "Кол-во": orderCount,
      "Сумма всех заказов": Math.round(order.priceWithDisc),
      "Сумма всех заказов с учетом скидки WB": Math.round(order.finishedPrice),
      "Средняя цена всех заказов": safeDivide(order.priceWithDisc, orderCount),
      "Средняя цена всех заказов с учетом скидки WB": safeDivide(order.finishedPrice, orderCount),
      "Скидка WB по всем заказам": safeDivide(order.spp, orderCount),
      "Кол-во выкупов": saleQuantity,
      "Сумма выкупов": Math.round(finishedPrice),
      "Сумма комиссии WB": Math.round(commission),
      "К оплате продавцу": Math.round(forPay),
      "Комиссия WB %": commissionPercent,
      "Себестоимость": calculatedCost.toFixed(2),
      "Маржа": Math.round(margin),
      "Сумма расходов на логистику": Math.round(deliveryRub),
      "Арк: Расходы": adv.search.sum,
      "Поиск: Расходы": adv.card.sum,
      "Арк: Просмотры": adv.search.views,
      "Поиск: Просмотры": adv.card.views,
      "Арк: Клики": adv.search.clicks,
      "Поиск: Клики": adv.card.clicks,
      "Арк: ATBs": adv.search.atbs,
      "Поиск: ATBs": adv.card.atbs,
      "Арк: Заказы": adv.search.orders,
      "Поиск: Заказы": adv.card.orders,
      "Арк: CTR": safeDivide(adv.search.clicks, adv.search.views),
      "Поиск: CTR": safeDivide(adv.card.clicks, adv.card.views),
      "Арк: CPC": safeDivide(adv.search.sum, adv.search.clicks),
      "Поиск: CPC": safeDivide(adv.card.sum, adv.card.clicks),
      "Прибыль": Math.round(profit),
      "Количество единиц": storage.barcodesCount,
      "Сумма ATBs по рекламе": adv.search.atbs + adv.card.atbs,
      "Добавления в корзину": atbByArticle,
      "Сумма хранения на единицу": storage.barcodesCount
        ? (storage.warehousePrice / storage.barcodesCount).toFixed(2)
        : ''
    });
  }

  send(ws, '⏳ Сохраняем данные в Firestore...');
  await batch.commit();
  send(ws, '✅ Данные успешно записаны в Firestore!');
}

  
  
  // === Запуск сервера
  const PORT = 5050;
  // Новый маршрут для получения данных
  app.get('/get-data', async (req, res) => {
    try {
      const date = req.query.date;
      if (!date) return res.status(400).json({ error: 'date is required' });
  
      const snapshot = await db.collection('reports').doc(date).collection('products').get();
      const results = [];
      snapshot.forEach(doc => results.push(doc.data()));
      res.json(results);
    } catch (err) {
      console.error('❌ Ошибка в /get-data:', err);
      res.status(500).json({ error: 'Ошибка сервера' });
    }
  });
  
  
  // === КАМПАНИИ ===

// Функция получить бюджет кампании
async function fetchCampaignBudget(campaignId, attempts = 5) {
    for (let i = 0; i < attempts; i++) {
      try {
        const url = `https://advert-api.wildberries.ru/adv/v1/budget?id=${campaignId}`;
        const res = await axios.get(url, {
          headers: { 'Authorization': `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' }
        });
        return res.data.total || 0;
      } catch (error) {
        const isRateLimit = error.response?.status === 429;
        if (isRateLimit && i < attempts - 1) {
          console.log(`⏳ 429 ошибка. Ждем 2 секунды перед повторной попыткой (${i + 1})`);
          await new Promise(resolve => setTimeout(resolve, 2000));
          continue;
        }
        console.error(`❌ Ошибка получения бюджета для кампании ${campaignId}:`, error.response?.data || error.message);
        return 0;
      }
    }
  }
  
  
  // Функция пополнить бюджет кампании
  async function depositBudget(campaignId, depositAmount) {
    try {
      const url = `https://advert-api.wildberries.ru/adv/v1/budget/deposit?id=${campaignId}`;
      const payload = { sum: depositAmount, type: 1, return: true };
      await axios.post(url, payload, {
        headers: { 'Authorization': `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' }
      });
    } catch (error) {
      console.error(`Ошибка пополнения бюджета для кампании ${campaignId}:`, error.response?.data || error.message);
      throw new Error('Не удалось пополнить бюджет');
    }
  }
  
  // Функция обработать кампании
  async function processCampaignsData(data) {
    const results = [];
    for (const item of data) {
      const status = item.status || '';
      if (![9, 11].includes(status)) continue;
      const name = item.name || '';
      const advertId = item.advertId || '';
      const type = item.type || '';
      const paramValue = (item.autoParams?.nmCPM?.[0]?.cpm || item.unitedParams?.[0]?.searchCPM) || '';
      const subjectId = item.unitedParams?.[0]?.subject?.id || '';
      const statusMessage = { 9: 'идут показы', 11: 'кампания на паузе' }[status];
      const campaignType = { 8: 'Автоматическая кампания', 9: 'Аукцион' }[type] || 'Устаревший тип';
      const budget = await fetchCampaignBudget(advertId);
      results.push({
        Name: name,
        AdvertId: advertId,
        CampaignType: campaignType,
        Status: statusMessage,
        ParamValue: paramValue,
        SubjectId: subjectId,
        Budget: budget
      });
    }
    return results;
  }
  
  // Функция получить кампании из WB
  async function fetchCampaignsData() {
    const url = 'https://advert-api.wildberries.ru/adv/v1/promotion/adverts';
    try {
      const params8 = { type: 8, status: [9, 11], order: 'create', direction: 'desc' };
      const params9 = { type: 9, status: [9, 11], order: 'create', direction: 'desc' };
      const [res8, res9] = await Promise.all([
        axios.post(url, [], { headers: { 'Authorization': `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' }, params: params8 }),
        axios.post(url, [], { headers: { 'Authorization': `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' }, params: params9 })
      ]);
      return [...(res8.data || []), ...(res9.data || [])];
    } catch (error) {
      console.error('Ошибка получения кампаний:', error.response?.data || error.message);
      return [];
    }
  }
  
  // === Маршруты для кампаний ===
  
  // Получить кампании
  app.get('/campaigns', async (req, res) => {
    try {
      const snapshot = await db.collection('campaigns').get();
      const campaigns = snapshot.docs.map(doc => doc.data());
      res.json(campaigns);
    } catch (error) {
      console.error('Ошибка получения кампаний:', error);
      res.status(500).json({ error: 'Ошибка сервера' });
    }
  });
  
  // Обновить кампании
  app.post('/campaigns/update', async (req, res) => {
    try {
      const rawData = await fetchCampaignsData();
      const campaigns = await processCampaignsData(rawData);
      const batch = db.batch();
      const campaignsRef = db.collection('campaigns');
  
      // Очищаем коллекцию перед перезаписью
      const existing = await campaignsRef.get();
      existing.docs.forEach(doc => batch.delete(doc.ref));
  
      campaigns.forEach(campaign => {
        const docRef = campaignsRef.doc(String(campaign.AdvertId));
        batch.set(docRef, campaign);
      });
  
      await batch.commit();
      res.json({ message: 'Кампании успешно обновлены' });
    } catch (error) {
      console.error('Ошибка обновления кампаний:', error);
      res.status(500).json({ error: 'Ошибка при обновлении кампаний' });
    }
  });
  
  // Пополнить бюджет кампании
  app.post('/campaigns/replenish', async (req, res) => {
    const { campaignId, depositAmount } = req.body;
    try {
      await depositBudget(campaignId, depositAmount);
      const updatedBudget = await fetchCampaignBudget(campaignId);
      const campaignRef = db.collection('campaigns').doc(String(campaignId));
      await campaignRef.update({ Budget: updatedBudget });
      res.json({ message: 'Бюджет успешно пополнен', updatedBudget });
    } catch (error) {
      console.error('Ошибка пополнения бюджета:', error);
      res.status(500).json({ error: 'Ошибка пополнения бюджета' });
    }
  });
  
// === РАБОТА С GOOGLE SHEETS ===


const { JWT } = require('google-auth-library');
const sheetsServiceAccount = require('./token.json');

const SCOPES = ['https://www.googleapis.com/auth/spreadsheets.readonly'];

function getAuthClient() {
  return new JWT(
    sheetsServiceAccount.client_email,
    null,
    sheetsServiceAccount.private_key,
    SCOPES
  );
}

async function listSheets() {
  const auth = getAuthClient();
  const sheets = google.sheets({ version: 'v4', auth });
  const spreadsheetId = '1GhPYpqsxeTYmvPKWP2SuScPf6_-gsnvNYubVW1vbDS4';

  const res = await sheets.spreadsheets.get({
    spreadsheetId,
  });

  const sheetNames = res.data.sheets.map(sheet => sheet.properties.title);
  return sheetNames;
}

async function getSheetData(sheetName) {
    const auth = getAuthClient();
    const sheets = google.sheets({ version: 'v4', auth });
    const spreadsheetId = '1GhPYpqsxeTYmvPKWP2SuScPf6_-gsnvNYubVW1vbDS4';
  
    const res = await sheets.spreadsheets.get({
      spreadsheetId,
      ranges: [sheetName],
      includeGridData: true,
    });
  
    const sheet = res.data.sheets[0];
    if (!sheet || !sheet.data || !sheet.data[0]) {
      return { tableHtml: '<p>Нет данных на листе.</p>' };
    }
  
    const rows = sheet.data[0].rowData || [];
  
    let table = '<table><tbody>';
  
    for (const row of rows) {
      table += '<tr>';
      const cells = row.values || [];
  
      // Ограничиваем столбцы только A-D (первые 4 столбца)
      for (let i = 0; i < 4; i++) {
        const cell = cells[i] || {}; // если ячейка пустая - создаём пустой объект
        const text = (cell.formattedValue || '');
        const bgColor = cell.effectiveFormat?.backgroundColor;
        const textColor = cell.effectiveFormat?.textFormat?.foregroundColor;
  
        let style = '';
  
        // Цвет фона
        if (bgColor) {
          const r = Math.round((bgColor.red ?? 1) * 255);
          const g = Math.round((bgColor.green ?? 1) * 255);
          const b = Math.round((bgColor.blue ?? 1) * 255);
          style += `background-color: rgb(${r},${g},${b});`;
        }
  
        // Цвет текста
        if (textColor) {
          const r = Math.round((textColor.red ?? 0) * 255);
          const g = Math.round((textColor.green ?? 0) * 255);
          const b = Math.round((textColor.blue ?? 0) * 255);
          style += `color: rgb(${r},${g},${b});`;
        }
  
        table += `<td style="${style}">${text}</td>`;
      }
      table += '</tr>';
    }
  
    table += '</tbody></table>';
  
    return { tableHtml: table };
  }
  
// === Маршруты ===

app.get('/sheets/list', async (req, res) => {
  try {
    const sheets = await listSheets();
    res.json(sheets);
  } catch (error) {
    console.error('Ошибка получения списка листов:', error);
    res.status(500).send('Ошибка получения списка листов');
  }
});

app.get('/sheets', async (req, res) => {
  const sheetName = req.query.sheetName;
  if (!sheetName) {
    return res.status(400).send('Не указано имя листа');
  }
  try {
    const { tableHtml } = await getSheetData(sheetName);
    res.send(tableHtml); // <-- отправляем готовую HTML-таблицу
  } catch (error) {
    console.error('Ошибка получения данных листа:', error);
    res.status(500).send('Ошибка получения данных листа');
  }
});

cron.schedule('0 7 * * *', async () => {
  console.log('⏰ [CRON] Автоматический запуск обработки данных в 7:00');

  const today = new Date();
  const dateTo = today.toISOString().split('T')[0];
  const twoWeeksAgo = new Date(today);
  twoWeeksAgo.setDate(today.getDate() - 7);
  const dateFrom = twoWeeksAgo.toISOString().split('T')[0];

  const dates = getDateRange(dateFrom, dateTo);

  try {
    for (const date of dates) {
      console.log(`▶️ [CRON] Обработка даты ${date}...`);
      await processDate(null, date);
    }
    console.log('✅ [CRON] Обработка всех дат завершена!');

    console.log('📤 [CRON] Начинаем выгрузку всех данных в Google Таблицу...');
    await exportAllReportsToGoogleSheets();
    console.log('✅ [CRON] Выгрузка в Google Таблицу завершена!');

  } catch (err) {
    console.error('❌ [CRON] Ошибка при автоматической обработке:', err);
  }
});


// Запуск сервера
server.listen(PORT, () => {
  console.log(`🚀 Сервер запущен на http://localhost:${PORT}`);
});

safeDivide
  
