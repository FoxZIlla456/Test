const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.AUTH_TOKEN || 'ooobs-task-2026';
const BASE_CRM = 'https://test.ooobs.ru/api/v3/crm';
const BASE_ERP = 'https://test.ooobs.ru/api/v3/erp';

class DSU {
  constructor(n) {
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.rank = new Array(n).fill(0);
  }
  find(x) {
    if (this.parent[x] !== x) this.parent[x] = this.find(this.parent[x]);
    return this.parent[x];
  }
  union(x, y) {
    const rx = this.find(x), ry = this.find(y);
    if (rx === ry) return;
    if (this.rank[rx] < this.rank[ry]) this.parent[rx] = ry;
    else if (this.rank[rx] > this.rank[ry]) this.parent[ry] = rx;
    else { this.parent[ry] = rx; this.rank[rx]++; }
  }
}

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  let phone = digits;
  if (phone.length === 10) phone = '7' + phone;
  if (phone.length !== 11 || !phone.startsWith('7')) return null;
  return '+' + phone;
}

function normalizeEmail(raw) {
  if (!raw) return null;
  const email = String(raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function fetchAllPages(baseUrl, token) {
  const items = [];
  let page = 1, totalPages = 1;
  do {
    const res = await fetch(`${baseUrl}?page=${page}`, {
      headers: { 'X-Auth-Token': token }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    items.push(...(data.items || []));
    totalPages = data.total_pages || 1;
    page++;
  } while (page <= totalPages);
  return items;
}

app.get('/result', async (req, res) => {
  try {
    const [crmItems, erpItems] = await Promise.all([
      fetchAllPages(BASE_CRM, TOKEN),
      fetchAllPages(BASE_ERP, TOKEN)
    ]);

    const crm_fetched = crmItems.length;
    const erp_fetched = erpItems.length;
    let records = [];
    let dropped = 0;

    // CRM
    for (const item of crmItems) {
      if (item.status === 'spam') { dropped++; continue; }
      const phones = [normalizePhone(item.phone)].filter(Boolean);
      const emails = [normalizeEmail(item.email)].filter(Boolean);
      if (phones.length === 0 && emails.length === 0) { dropped++; continue; }
      
      records.push({
        source: 'crm', name: item.name || '', phones, emails,
        amount: typeof item.amount === 'number' ? item.amount : 0,
        updatedAt: item.updated_at ? new Date(item.updated_at).getTime() : 0,
      });
    }

    // ERP
    for (const item of erpItems) {
      const phones = (item.contacts?.phones || []).map(normalizePhone).filter(Boolean);
      const emails = (item.contacts?.emails || []).map(normalizeEmail).filter(Boolean);
      if (phones.length === 0 && emails.length === 0) { dropped++; continue; }

      records.push({
        source: 'erp', name: item.full_name || '', phones, emails,
        amount: typeof item.balance === 'number' ? item.balance : 0,
        updatedAt: item.changed ? new Date(item.changed).getTime() : 0,
      });
    }

    // Служебные контакты (3+)
    const phoneCount = new Map(), emailCount = new Map();
    for (const rec of records) {
      for (const p of rec.phones) phoneCount.set(p, (phoneCount.get(p) || 0) + 1);
      for (const e of rec.emails) emailCount.set(e, (emailCount.get(e) || 0) + 1);
    }
    const servicePhones = new Set(), serviceEmails = new Set();
    for (const [p, cnt] of phoneCount) if (cnt >= 3) servicePhones.add(p);
    for (const [e, cnt] of emailCount) if (cnt >= 3) serviceEmails.add(e);

    // DSU
    const n = records.length;
    const dsu = new DSU(n);
    const phoneToIndices = new Map(), emailToIndices = new Map();

    records.forEach((rec, idx) => {
      for (const p of rec.phones) {
        if (servicePhones.has(p)) continue;
        if (!phoneToIndices.has(p)) phoneToIndices.set(p, []);
        phoneToIndices.get(p).push(idx);
      }
      for (const e of rec.emails) {
        if (serviceEmails.has(e)) continue;
        if (!emailToIndices.has(e)) emailToIndices.set(e, []);
        emailToIndices.get(e).push(idx);
      }
    });

    for (const indices of phoneToIndices.values()) for (let i = 1; i < indices.length; i++) dsu.union(indices[0], indices[i]);
    for (const indices of emailToIndices.values()) for (let i = 1; i < indices.length; i++) dsu.union(indices[0], indices[i]);

    // Группировка
    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const root = dsu.find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(records[i]);
    }

    const clients = [];
    for (const group of groups.values()) {
      let amount = 0;
      let latest = group[0];
      const phonesSet = new Set(), emailsSet = new Set(), sourcesSet = new Set();

      for (const rec of group) {
        amount += rec.amount;
        sourcesSet.add(rec.source);
        if (rec.updatedAt > latest.updatedAt) latest = rec;
        for (const p of rec.phones) if (!servicePhones.has(p)) phonesSet.add(p);
        for (const e of rec.emails) if (!serviceEmails.has(e)) emailsSet.add(e);
      }

      if (phonesSet.size === 0 && emailsSet.size === 0) continue;
      
      // НОВОЕ ПРАВИЛО: исключаем мелочевку < 200
      if (amount < 200) continue; 

      clients.push({
        name: latest.name,
        phones: Array.from(phonesSet),
        emails: Array.from(emailsSet),
        amount,
        sources: Array.from(sourcesSet),
      });
    }

    // duplicates_merged считаем ДО правила о мелочевке (сколько записей схлопнулось)
    const duplicates_merged = records.length - groups.size;

    res.json({
      clients,
      stats: {
        crm_fetched,
        erp_fetched,
        records_dropped: dropped,
        duplicates_merged,
        unique_clients: clients.length
      },
      _service_contacts: { // Удобно для тебя, можно оставить
        phones: Array.from(servicePhones),
        emails: Array.from(serviceEmails)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));