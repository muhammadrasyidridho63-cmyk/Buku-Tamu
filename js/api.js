/**
 * ============================================================================
 * SAPA (Sistem Antrean & Pendaftaran Terpadu) — API CLIENT & TURBO CACHE ENGINE
 * ============================================================================
 * Menggabungkan pola gas-pro-api + gas-scale-turbo:
 * - POST wajib menggunakan Content-Type: text/plain;charset=utf-8 (Anti-CORS)
 * - SWR Cache di localStorage (tampil 0ms, refresh latar belakang)
 * - Deduplikasi request in-flight + writeEpoch invalidation
 * - Batcher otomatis dalam satu tick event-loop
 * - Mode Pratinjau Lokal otomatis aktif HANYA jika GAS_URL masih placeholder
 * ============================================================================
 */
window.ApiClient = (function () {
  const SWR_PREFIX = 'etamu_swr_v2_';
  const TOKEN_KEY = 'etamu_session_token';
  const USER_KEY = 'etamu_session_user';
  const DEMO_DB_KEY = 'etamu_demo_db_v2';

  const _inflight = {};
  let _writeEpoch = 0;
  let _batchPending = [];
  let _batchTimer = null;

  function getGasUrl() {
    return (window.APP_CONFIG && window.APP_CONFIG.GAS_URL) ? String(window.APP_CONFIG.GAS_URL).trim() : '';
  }

  function isDemoMode() {
    const u = getGasUrl();
    return !u || u.indexOf('YOUR_GAS_WEB_APP_ID') > -1 || u.indexOf('/exec') === -1;
  }

  function getToken() {
    try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  }

  function setSession(token, user) {
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
      else localStorage.removeItem(USER_KEY);
    } catch (e) {}
  }

  function getUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function swrGet(key, maxAgeMs) {
    try {
      const raw = localStorage.getItem(SWR_PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (maxAgeMs && (Date.now() - parsed.ts > maxAgeMs)) return null;
      return parsed.val;
    } catch (e) {
      return null;
    }
  }

  function swrSet(key, val) {
    try {
      localStorage.setItem(SWR_PREFIX + key, JSON.stringify({ ts: Date.now(), val: val }));
    } catch (e) {}
  }

  function swrClearPrefix(prefix) {
    try {
      const full = SWR_PREFIX + (prefix || '');
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf(full) === 0) localStorage.removeItem(k);
      });
    } catch (e) {}
  }

  function isReadAction(action) {
    return /^(boot|pantau\.boot|admin\.|jadwal\.list|users\.list|pengaturan\.get|struk\.list|struk\.semua|struk\.detail|printer\.get|verifikasi|auth\.me|crm\.list|blast\.list|notif\.config\.get|notif\.antrian\.list|wa\.cekStatus)/i.test(action);
  }

  /**
   * Invalidasi SWR terarah sesuai scope mutasi (GAS Scale Turbo)
   * Mencegah 1 aksi tulis menghapus seluruh cache SWR milik tab/modul lain.
   */
  function invalidateSwrForAction(action) {
    if (/^(daftarPtsp|daftarSidang|daftarPimpinan|ptsp\.|sidang\.|pimpinan\.|tamu\.)/i.test(action)) {
      swrClearPrefix('bootPublic');
      swrClearPrefix('pantau_boot');
      swrClearPrefix('admin_dash_');
      return;
    }
    if (/^jadwal\./i.test(action)) {
      swrClearPrefix('bootPublic');
      swrClearPrefix('pantau_boot');
      swrClearPrefix('admin_jadwal');
      return;
    }
    if (/^users\./i.test(action)) {
      swrClearPrefix('admin_users');
      return;
    }
    if (/^(pengaturan|loket|peran|ruang|logo|rahasia|struk|printer)\./i.test(action)) {
      swrClearPrefix('bootPublic');
      swrClearPrefix('admin_pengaturan');
      return;
    }
    if (/^(notif|crm|blast|wa)\./i.test(action)) {
      swrClearPrefix('crm_');
      swrClearPrefix('notif_');
      swrClearPrefix('blast_');
      return;
    }
    swrClearPrefix('');
  }

  async function rawPost(action, data) {
    if (isDemoMode()) {
      return DemoBackend.handle(action, data, getToken());
    }
    const url = getGasUrl();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // WAJIB anti-CORS preflight
      body: JSON.stringify({
        action: action,
        data: data || {},
        token: getToken()
      })
    });
    const json = await res.json();
    if (json && json.nq > 0) {
      setTimeout(function () {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'drainQueue', data: {} })
        }).catch(function () {});
      }, 250);
    }
    return json;
  }

  /**
   * Pemanggilan API teroptimasi dengan deduplikasi in-flight & writeEpoch
   */
  async function call(action, data, opts) {
    opts = opts || {};
    const read = isReadAction(action);

    if (!read) {
      _writeEpoch++;
      invalidateSwrForAction(action); // Invalidasi SWR terarah sesuai scope
      const res = await rawPost(action, data);
      if (res && res.code === 'UNAUTHORIZED') {
        setSession('', null);
        window.dispatchEvent(new CustomEvent('etamu:unauthorized'));
      }
      return res;
    }

    const reqKey = _writeEpoch + '|' + action + '|' + JSON.stringify(data || {});
    if (_inflight[reqKey]) {
      return _inflight[reqKey];
    }

    const promise = rawPost(action, data).then(function (res) {
      if (res && res.success && opts.swrKey) {
        swrSet(opts.swrKey, res.data);
      }
      if (res && res.code === 'UNAUTHORIZED') {
        setSession('', null);
        window.dispatchEvent(new CustomEvent('etamu:unauthorized'));
      }
      return res;
    }).finally(function () {
      delete _inflight[reqKey];
    });

    _inflight[reqKey] = promise;
    return promise;
  }

  /**
   * Batcher otomatis: menggabungkan beberapa request read dalam satu tick
   * Mendukung SWR key opsional agar hasil batch langsung disimpan ke cache lokal.
   */
  function callBatched(action, data, opts) {
    opts = opts || {};
    return new Promise(function (resolve, reject) {
      _batchPending.push({ action: action, data: data || {}, opts: opts, resolve: resolve, reject: reject });
      if (!_batchTimer) {
        _batchTimer = setTimeout(async function () {
          const batch = _batchPending.slice();
          _batchPending = [];
          _batchTimer = null;
          if (batch.length === 1) {
            try {
              batch[0].resolve(await call(batch[0].action, batch[0].data, batch[0].opts));
            } catch (e) {
              batch[0].reject(e);
            }
            return;
          }
          try {
            const res = await rawPost('batch', {
              calls: batch.map(function (b) { return { action: b.action, data: b.data }; })
            });
            if (res && res.success && Array.isArray(res.data)) {
              batch.forEach(function (b, idx) {
                const itemRes = res.data[idx];
                if (itemRes && itemRes.success && b.opts && b.opts.swrKey) {
                  swrSet(b.opts.swrKey, itemRes.data);
                }
                if (itemRes && itemRes.code === 'UNAUTHORIZED') {
                  setSession('', null);
                  window.dispatchEvent(new CustomEvent('etamu:unauthorized'));
                }
                b.resolve(itemRes);
              });
            } else {
              batch.forEach(function (b) { b.resolve(res); });
            }
          } catch (err) {
            batch.forEach(function (b) { b.reject(err); });
          }
        }, 0);
      }
    });
  }

  // ==========================================================================
  // SIMULATOR LOKAL (Hanya aktif jika GAS_URL belum dikonfigurasi)
  // ==========================================================================
  const DemoBackend = (function () {
    function todayYmd() {
      const d = new Date();
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function todayCompact() {
      return todayYmd().replace(/-/g, '');
    }

    function isSameLocalDay(iso, targetYmd) {
      if (!iso) return false;
      const d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso).slice(0, 10) === targetYmd;
      const y = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      return y === targetYmd;
    }

    function initDb() {
      const saved = localStorage.getItem(DEMO_DB_KEY);
      if (saved) {
        try {
          const parsed = JSON.parse(saved);
          if (parsed && !Array.isArray(parsed.pimpinan)) parsed.pimpinan = [];
          if (parsed && Array.isArray(parsed.users)) {
            const hasSidang = parsed.users.some(function (u) { return String(u.Username).toLowerCase() === 'sidang'; });
            if (!hasSidang) {
              parsed.users.push({ Username: 'sidang', Nama_Petugas: 'Ahmad Faisal, S.H. (Petugas Sidang)', Role: 'Panitera', Status_Aktif: 'Aktif' });
              localStorage.setItem(DEMO_DB_KEY, JSON.stringify(parsed));
            }
          }
          return parsed;
        } catch (e) {}
      }
      const now = Date.now();
      const ymd = todayYmd();
      const cmp = todayCompact();
      const db = {
        pengaturan: {
          NAMA_SATKER: 'PENGADILAN TATA USAHA NEGARA',
          ALAMAT_SATKER: 'Jl. Kolonel H. Barlian No. 45, Palembang',
          KODE_UNIT: 'W2.TUN.01 • PTSP & PERSIDANGAN',
          JAM_LAYANAN: '08.00 - 15.00 WIB',
          PREFIX_PTSP: 'P-',
          PREFIX_SIDANG: 'S-',
          PREFIX_PIMPINAN: 'TP-',
          PEJABAT_PIMPINAN_JSON: JSON.stringify([
            { nama: 'Ketua', keterangan: 'Ketua Pengadilan' },
            { nama: 'Wakil Ketua', keterangan: 'Wakil Ketua Pengadilan' },
            { nama: 'Panitera', keterangan: 'Panitera' },
            { nama: 'Sekretaris', keterangan: 'Sekretaris' }
          ]),
          CATATAN_KAKI_STRUK: 'Simpan struk ini selama berada di lingkungan pengadilan.',
          AUTO_RESET_DETIK: '30',
          LOKET_PTSP_JSON: JSON.stringify([
            { kode: 'e-Court', nama: 'Loket e-Court', badge: 'LOKET 1', deskripsi: 'Pendaftaran perkara online, e-Filing & aktivasi akun.' },
            { kode: 'Informasi', nama: 'Informasi & Posbakum', badge: 'LOKET 2', deskripsi: 'Informasi publik, PPID & layanan konsultasi hukum.' },
            { kode: 'Hukum', nama: 'Kepaniteraan Hukum', badge: 'LOKET 3', deskripsi: 'Legalisasi surat kuasa, surat keterangan & salinan putusan.' },
            { kode: 'Umum', nama: 'Umum & Kesekretariatan', badge: 'LOKET 4', deskripsi: 'Surat masuk/keluar, kepegawaian & audiensi kedinasan.' }
          ]),
          PERAN_SIDANG_JSON: JSON.stringify([
            { nama: 'Penggugat', keterangan: 'Pihak Utama' },
            { nama: 'Tergugat', keterangan: 'Instansi / Pejabat' },
            { nama: 'Turut Tergugat', keterangan: 'Pihak Terkait' },
            { nama: 'Kuasa Hukum', keterangan: 'Advokat / Jaksa TUN' },
            { nama: 'Saksi', keterangan: 'Fakta / Kejadian' },
            { nama: 'Ahli', keterangan: 'Keterangan Khusus' }
          ]),
          RUANG_SIDANG_JSON: JSON.stringify([
            { nama: 'Ruang Sidang Utama (Kartika)', keterangan: 'Lantai 1' },
            { nama: 'Ruang Sidang II (Tirta)', keterangan: 'Lantai 1' },
            { nama: 'Ruang Sidang III (Candra)', keterangan: 'Lantai 2' },
            { nama: 'Ruang Pemeriksaan Persiapan / Mediasi', keterangan: 'Lantai 1' }
          ]),
          LOGO_URL: '',
          JUDUL_KARTU_PTSP: 'Tamu Pelayanan PTSP',
          DESK_KARTU_PTSP: 'Untuk administrasi perkara, pendaftaran e-Court, legalisasi produk pengadilan, dan permohonan informasi publik (PPID).',
          JUDUL_KARTU_SIDANG: 'Tamu Persidangan',
          DESK_KARTU_SIDANG: 'Untuk para pihak berperkara, kuasa hukum, saksi, dan ahli yang menghadiri agenda persidangan tata usaha negara hari ini.',
          JUDUL_KARTU_PIMPINAN: 'Tamu Pimpinan',
          DESK_KARTU_PIMPINAN: 'Untuk tamu yang akan menghadap pimpinan pengadilan: Ketua, Wakil Ketua, Panitera, atau Sekretaris, dengan keperluan kedinasan maupun audiensi.',
          MENU_BERANDA: 'Beranda',
          MENU_PTSP: 'Registrasi PTSP',
          MENU_PTSP_M: 'PTSP',
          MENU_SIDANG: 'Registrasi Sidang',
          MENU_SIDANG_M: 'Sidang',
          MENU_PIMPINAN: 'Registrasi Pimpinan',
          MENU_PIMPINAN_M: 'Pimpinan',
          MENU_TIKET: 'Tiket Digital',
          MENU_TIKET_M: 'Tiket',
          MENU_DISPLAY: 'Display TV',
          HEADER_JUDUL: 'SAPA',
          HEADER_BADGE: 'PTUN',
          HEADER_LABEL_SYNC: 'Live Sync WIB',
          HEADER_TOMBOL_PASANG: 'Pasang App'
        },
        jadwal: [
          { ID_Jadwal: 'JDW-01', Tanggal: ymd, Nomor_Perkara: '24/G/2026/PTUN.PLG', Ruang_Sidang: 'Ruang Sidang Utama (Kartika)', Agenda: 'Pembuktian Surat & Saksi Penggugat', Status_Jadwal: 'Aktif' },
          { ID_Jadwal: 'JDW-02', Tanggal: ymd, Nomor_Perkara: '18/G/TF/2026/PTUN.PLG', Ruang_Sidang: 'Ruang Sidang Tirta', Agenda: 'Pemeriksaan Persiapan & Perbaikan Gugatan', Status_Jadwal: 'Aktif' },
          { ID_Jadwal: 'JDW-03', Tanggal: ymd, Nomor_Perkara: '05/G/2026/PTUN.PLG', Ruang_Sidang: 'Ruang Sidang Utama (Kartika)', Agenda: 'Pembacaan Putusan Akhir', Status_Jadwal: 'Aktif' }
        ],
        ptsp: [
          {
            ID_Tiket: 'PTSP-' + cmp + '-001',
            Waktu_Masuk: new Date(now - 52 * 60000).toISOString(),
            Waktu_Keluar: new Date(now - 38 * 60000).toISOString(),
            Nomor_Antrean: 'P-001',
            Nama_Lengkap: 'Bambang Wijaya, S.H.',
            Asal_Instansi: 'Kantor Hukum Wijaya & Partners',
            No_HP: '081234567890',
            Loket_Tujuan: 'e-Court',
            Keperluan: 'Pendaftaran gugatan elektronik dan aktivasi akun',
            Status_Layanan: 'Selesai',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          },
          {
            ID_Tiket: 'PTSP-' + cmp + '-002',
            Waktu_Masuk: new Date(now - 24 * 60000).toISOString(),
            Waktu_Keluar: '',
            Nomor_Antrean: 'P-002',
            Nama_Lengkap: 'Siti Rahmawati, S.E.',
            Asal_Instansi: 'PT Bumi Hijau Mandiri',
            No_HP: '081398765432',
            Loket_Tujuan: 'e-Court',
            Keperluan: 'Verifikasi akun pengguna terdaftar badan hukum',
            Status_Layanan: 'Dilayani',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          },
          {
            ID_Tiket: 'PTSP-' + cmp + '-003',
            Waktu_Masuk: new Date(now - 11 * 60000).toISOString(),
            Waktu_Keluar: '',
            Nomor_Antrean: 'P-003',
            Nama_Lengkap: 'Dr. Hendra Wijaya, S.H.',
            Asal_Instansi: 'Hendra & Partners Law Office',
            No_HP: '081122334455',
            Loket_Tujuan: 'Hukum',
            Keperluan: 'Legalisasi surat kuasa & salinan putusan resmi',
            Status_Layanan: 'Menunggu',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          },
          {
            ID_Tiket: 'PTSP-' + cmp + '-004',
            Waktu_Masuk: new Date(now - 5 * 60000).toISOString(),
            Waktu_Keluar: '',
            Nomor_Antrean: 'P-004',
            Nama_Lengkap: 'Nurul Hidayati',
            Asal_Instansi: 'Pribadi / Masyarakat Umum',
            No_HP: '085266778899',
            Loket_Tujuan: 'Informasi',
            Keperluan: 'Permohonan informasi PPID & syarat prodeo',
            Status_Layanan: 'Menunggu',
            Link_Foto: '',
            Petugas_Input: 'Petugas Keamanan Lobi'
          }
        ],
        pimpinan: [],
        sidang: [
          {
            ID_Tiket: 'SDG-' + cmp + '-001',
            Waktu_Masuk: new Date(now - 45 * 60000).toISOString(),
            Waktu_Keluar: new Date(now - 15 * 60000).toISOString(),
            Nomor_Antrean: 'S-001',
            Nama_Lengkap: 'Bambang Soediro',
            No_HP: '081277889900',
            Peran_Sidang: 'Saksi',
            Nomor_Perkara: '18/G/TF/2026/PTUN.PLG',
            Ruang_Sidang: 'Ruang Sidang Tirta',
            Status_Kehadiran: 'Selesai',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          },
          {
            ID_Tiket: 'SDG-' + cmp + '-002',
            Waktu_Masuk: new Date(now - 18 * 60000).toISOString(),
            Waktu_Keluar: '',
            Nomor_Antrean: 'S-002',
            Nama_Lengkap: 'Ahmad Fauzi, S.H.',
            No_HP: '081198765432',
            Peran_Sidang: 'Kuasa Hukum',
            Nomor_Perkara: '24/G/2026/PTUN.PLG',
            Ruang_Sidang: 'Ruang Sidang Utama (Kartika)',
            Status_Kehadiran: 'Hadir di Ruang Tunggu',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          },
          {
            ID_Tiket: 'SDG-' + cmp + '-003',
            Waktu_Masuk: new Date(now - 9 * 60000).toISOString(),
            Waktu_Keluar: '',
            Nomor_Antrean: 'S-003',
            Nama_Lengkap: 'Ir. Kusuma Wardhani',
            No_HP: '081344556677',
            Peran_Sidang: 'Tergugat',
            Nomor_Perkara: '24/G/2026/PTUN.PLG',
            Ruang_Sidang: 'Ruang Sidang Utama (Kartika)',
            Status_Kehadiran: 'Masuk Ruang Sidang',
            Link_Foto: '',
            Petugas_Input: 'Mandiri'
          }
        ],
        users: [
          { Username: 'admin', Nama_Petugas: 'Administrator PTUN', Role: 'Admin', Status_Aktif: 'Aktif' },
          { Username: 'ptsp', Nama_Petugas: 'Sri Mulyani (PTSP)', Role: 'PTSP', Status_Aktif: 'Aktif' },
          { Username: 'sidang', Nama_Petugas: 'Ahmad Faisal, S.H. (Petugas Sidang)', Role: 'Panitera', Status_Aktif: 'Aktif' },
          { Username: 'panitera', Nama_Petugas: 'Irwan Santoso, S.H. (Petugas Sidang)', Role: 'Panitera', Status_Aktif: 'Aktif' },
          { Username: 'satpam', Nama_Petugas: 'Dedi Kurniawan (Satpam)', Role: 'Satpam', Status_Aktif: 'Aktif' }
        ],
        templates: [
          {
            ID_Template: 'TIKET_PTSP',
            Nama_Template: 'Tiket Antrean PTSP Standar',
            Jenis: 'PTSP',
            Aktif: 'YA',
            Versi: 1,
            Isi_Direktif: [
              '[C][B]{{SATKER_NAMA}}',
              '[C]{{SATKER_ALAMAT}}',
              '[C]{{KODE_UNIT}}',
              '[=]',
              '[C]NOMOR ANTREAN PTSP',
              '[C][2][B]{{NOMOR_ANTREAN}}',
              '[C][BOX]{{LOKET}}',
              '[-]',
              '[LR]Kode Tiket||{{ID_TIKET}}',
              '[LR]Nama||{{NAMA}}',
              '[LR]Instansi||{{INSTANSI}}',
              '[LR]Tanggal||{{TANGGAL}}',
              '[LR]Jam Masuk||{{JAM}} WIB',
              '[LR]Status||{{STATUS}}',
              '{{?KEPERLUAN}}[-]',
              '[L]Keperluan: {{KEPERLUAN}}{{/KEPERLUAN}}',
              '[-]',
              '[C][QR]{{URL_VERIFIKASI}}',
              '[C]Pindai QR untuk cek status / check-out',
              '[C]{{CATATAN_KAKI}}',
              '[FEED][CUT]'
            ].join('\n'),
            Riwayat_JSON: '[]',
            Updated_At: new Date().toISOString()
          },
          {
            ID_Template: 'TIKET_SIDANG',
            Nama_Template: 'Tiket Kehadiran Sidang Standar',
            Jenis: 'SIDANG',
            Aktif: 'YA',
            Versi: 1,
            Isi_Direktif: [
              '[C][B]{{SATKER_NAMA}}',
              '[C]{{SATKER_ALAMAT}}',
              '[C]{{KODE_UNIT}}',
              '[=]',
              '[C]ANTREAN PERSIDANGAN',
              '[C][2][B]{{NOMOR_ANTREAN}}',
              '[C][BOX]{{PERAN}}',
              '[-]',
              '[LR]Kode Tiket||{{ID_TIKET}}',
              '[LR]Nama||{{NAMA}}',
              '[LR]No. Perkara||{{NOMOR_PERKARA}}',
              '[LR]Ruang Sidang||{{RUANG_SIDANG}}',
              '[LR]Jam Hadir||{{JAM}} WIB',
              '[LR]Status||{{STATUS}}',
              '[-]',
              '[C][QR]{{URL_VERIFIKASI}}',
              '[C]Tunjukkan kepada Petugas Sidang / Satpam',
              '[C]{{CATATAN_KAKI}}',
              '[FEED][CUT]'
            ].join('\n'),
            Riwayat_JSON: '[]',
            Updated_At: new Date().toISOString()
          },
          {
            ID_Template: 'TIKET_PIMPINAN',
            Nama_Template: 'Tiket Antrean Pimpinan Standar',
            Jenis: 'PIMPINAN',
            Aktif: 'YA',
            Versi: 1,
            Isi_Direktif: [
              '[C][B]{{SATKER_NAMA}}',
              '[C]{{SATKER_ALAMAT}}',
              '[C]{{KODE_UNIT}}',
              '[=]',
              '[C]NOMOR ANTREAN PIMPINAN',
              '[C][2][B]{{NOMOR_ANTREAN}}',
              '[C][BOX]MENGHADAP {{PEJABAT}}',
              '[-]',
              '[LR]Kode Tiket||{{ID_TIKET}}',
              '[LR]Nama||{{NAMA}}',
              '[LR]Instansi||{{INSTANSI}}',
              '[LR]Menghadap||{{PEJABAT}}',
              '[LR]Tanggal||{{TANGGAL}}',
              '[LR]Jam Masuk||{{JAM}} WIB',
              '[LR]Status||{{STATUS}}',
              '{{?KEPERLUAN}}[-]',
              '[L]Keperluan: {{KEPERLUAN}}{{/KEPERLUAN}}',
              '[-]',
              '[C][QR]{{URL_VERIFIKASI}}',
              '[C]Pindai QR untuk cek status / check-out',
              '[C]{{CATATAN_KAKI}}',
              '[FEED][CUT]'
            ].join('\n'),
            Riwayat_JSON: '[]',
            Updated_At: new Date().toISOString()
          }
        ],
        printer: { lebarMm: 58, metode: 'browser', autoCut: true, beep: false, rangkap: 1, hematKertas: false }
      };
      localStorage.setItem(DEMO_DB_KEY, JSON.stringify(db));
      return db;
    }

    function saveDb(db) {
      localStorage.setItem(DEMO_DB_KEY, JSON.stringify(db));
    }

    function handle(action, data, token) {
      const db = initDb();
      const ymd = todayYmd();
      const cmp = todayCompact();

      if (action === 'batch') {
        return {
          success: true,
          data: (data.calls || []).map(function (c) { return handle(c.action, c.data || {}, token); })
        };
      }

      if (action === 'bootPublic') {
        const ptspToday = db.ptsp.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); });
        const sidangToday = db.sidang.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); });
        const pimpinanToday = (db.pimpinan || []).filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); });
        const dilayani = ptspToday.filter(function (r) { return r.Status_Layanan === 'Dilayani'; });
        const dilayaniPim = pimpinanToday.filter(function (r) { return r.Status_Layanan === 'Dilayani'; });
        return {
          success: true,
          demo: true,
          data: {
            pengaturan: db.pengaturan,
            jadwalHariIni: db.jadwal.filter(function (j) { return j.Tanggal === ymd && j.Status_Jadwal !== 'Dihapus'; }),
            ringkasan: {
              tanggal: ymd,
              ptspTotal: ptspToday.length,
              ptspMenunggu: ptspToday.filter(function (r) { return r.Status_Layanan === 'Menunggu'; }).length,
              ptspBerjalan: dilayani.length ? dilayani[dilayani.length - 1].Nomor_Antrean : (ptspToday.length ? ptspToday[ptspToday.length - 1].Nomor_Antrean : 'P-000'),
              ptspBerikutnya: db.pengaturan.PREFIX_PTSP + String(ptspToday.length + 1).padStart(3, '0'),
              sidangTotal: sidangToday.length,
              sidangMenunggu: sidangToday.filter(function (r) { return r.Status_Kehadiran === 'Hadir di Ruang Tunggu'; }).length,
              sidangBerikutnya: db.pengaturan.PREFIX_SIDANG + String(sidangToday.length + 1).padStart(3, '0'),
              pimpinanTotal: pimpinanToday.length,
              pimpinanMenunggu: pimpinanToday.filter(function (r) { return r.Status_Layanan === 'Menunggu'; }).length,
              pimpinanBerjalan: dilayaniPim.length ? dilayaniPim[dilayaniPim.length - 1].Nomor_Antrean : (pimpinanToday.length ? pimpinanToday[pimpinanToday.length - 1].Nomor_Antrean : 'TP-000'),
              pimpinanBerikutnya: (db.pengaturan.PREFIX_PIMPINAN || 'TP-') + String(pimpinanToday.length + 1).padStart(3, '0'),
              totalHariIni: ptspToday.length + sidangToday.length + pimpinanToday.length,
              totalSelesai: ptspToday.filter(function (r) { return r.Status_Layanan === 'Selesai'; }).length + sidangToday.filter(function (r) { return r.Status_Kehadiran === 'Selesai'; }).length + pimpinanToday.filter(function (r) { return r.Status_Layanan === 'Selesai'; }).length
            },
            struk: { templates: db.templates, printer: db.printer },
            serverWib: new Date().toISOString()
          }
        };
      }

      if (action === 'daftarPtsp' || action === 'ptsp.daftarPetugas') {
        if (!data.nama || !data.instansi) return { success: false, message: 'Nama dan Instansi wajib diisi.' };
        const todayCount = db.ptsp.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).length;
        const seq = todayCount + 1;
        const pad = String(seq).padStart(3, '0');
        const noAntrean = (db.pengaturan.PREFIX_PTSP || 'P-') + pad;
        const idTiket = 'PTSP-' + cmp + '-' + pad;
        const item = {
          jalur: 'PTSP',
          ID_Tiket: idTiket,
          Waktu_Masuk: new Date().toISOString(),
          Waktu_Keluar: '',
          Nomor_Antrean: noAntrean,
          Nama_Lengkap: data.nama.trim(),
          Asal_Instansi: data.instansi.trim(),
          No_HP: data.noHp || '',
          Loket_Tujuan: data.loket || 'e-Court',
          Keperluan: data.keperluan || '',
          Status_Layanan: 'Menunggu',
          Link_Foto: data.fotoBase64 || '',
          Petugas_Input: action === 'ptsp.daftarPetugas' ? 'Petugas' : 'Mandiri',
          Antrean_Depan: db.ptsp.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd) && r.Status_Layanan === 'Menunggu'; }).length,
          Estimasi_Menit: 6,
          Sig: 'DEMO' + pad
        };
        db.ptsp.push(item);
        saveDb(db);
        return { success: true, data: item, message: 'Registrasi Tamu PTSP berhasil!' };
      }

      if (action === 'daftarSidang' || action === 'sidang.daftarPetugas') {
        if (!data.nama || !data.nomorPerkara || !data.agenda) return { success: false, message: 'Nama, Nomor Perkara, dan Agenda Sidang wajib diisi.' };
        const todayCount = db.sidang.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).length;
        const seq = todayCount + 1;
        const pad = String(seq).padStart(3, '0');
        const noAntrean = (db.pengaturan.PREFIX_SIDANG || 'S-') + pad;
        const idTiket = 'SDG-' + cmp + '-' + pad;
        const item = {
          jalur: 'SIDANG',
          ID_Tiket: idTiket,
          Waktu_Masuk: new Date().toISOString(),
          Waktu_Keluar: '',
          Nomor_Antrean: noAntrean,
          Nama_Lengkap: data.nama.trim(),
          No_HP: data.noHp || '',
          Peran_Sidang: data.peran || 'Penggugat',
          Nomor_Perkara: data.nomorPerkara.trim(),
          Ruang_Sidang: data.ruangSidang || 'Belum Ditentukan',
          Agenda: data.agenda || '',
          Status_Kehadiran: 'Hadir di Ruang Tunggu',
          Link_Foto: data.fotoBase64 || '',
          Petugas_Input: action === 'sidang.daftarPetugas' ? 'Petugas' : 'Mandiri',
          Sig: 'DEMO' + pad
        };
        db.sidang.push(item);
        saveDb(db);
        return { success: true, data: item, message: 'Kehadiran Sidang berhasil dikonfirmasi!' };
      }

      if (action === 'daftarPimpinan' || action === 'pimpinan.daftarPetugas') {
        if (!data.nama || !data.instansi || !data.pejabat) return { success: false, message: 'Nama, Instansi, dan Pejabat tujuan wajib diisi.' };
        if (!Array.isArray(db.pimpinan)) db.pimpinan = [];
        const todayCountP = db.pimpinan.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).length;
        const seqP = todayCountP + 1;
        const padP = String(seqP).padStart(3, '0');
        const itemP = {
          jalur: 'PIMPINAN',
          ID_Tiket: 'PMN-' + cmp + '-' + padP,
          Waktu_Masuk: new Date().toISOString(),
          Waktu_Keluar: '',
          Nomor_Antrean: (db.pengaturan.PREFIX_PIMPINAN || 'TP-') + padP,
          Nama_Lengkap: data.nama.trim(),
          Asal_Instansi: data.instansi.trim(),
          No_HP: data.noHp || '',
          Pejabat_Tujuan: data.pejabat,
          Keperluan: data.keperluan || '',
          Status_Layanan: 'Menunggu',
          Link_Foto: '',
          Petugas_Input: action === 'pimpinan.daftarPetugas' ? 'Petugas' : 'Mandiri',
          Antrean_Depan: db.pimpinan.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd) && r.Status_Layanan === 'Menunggu'; }).length,
          Estimasi_Menit: 6,
          Sig: 'DEMO' + padP
        };
        db.pimpinan.push(itemP);
        saveDb(db);
        return { success: true, data: itemP, message: 'Registrasi Tamu Pimpinan berhasil!' };
      }

      if (action === 'auth.login') {
        const u = String(data.username || '').trim().toLowerCase();
        let found = db.users.find(function (x) { return String(x.Username).toLowerCase() === u && x.Status_Aktif === 'Aktif'; });
        // Dukungan alias jika user login 'sidang' atau 'panitera'
        if (!found && (u === 'sidang' || u === 'petugassidang')) {
          found = db.users.find(function (x) { return String(x.Username).toLowerCase() === 'panitera' && x.Status_Aktif === 'Aktif'; });
          if (!found) {
            found = { Username: 'sidang', Nama_Petugas: 'Petugas Sidang', Role: 'Panitera', Status_Aktif: 'Aktif' };
            db.users.push(found);
            saveDb(db);
          }
        }
        if (!found && u === 'panitera') {
          found = db.users.find(function (x) { return String(x.Username).toLowerCase() === 'sidang' && x.Status_Aktif === 'Aktif'; });
        }
        if (!found || !data.pin) {
          return { success: false, message: 'Username tidak ditemukan atau PIN kosong (Mode Pratinjau: gunakan username admin / ptsp / sidang / satpam dengan PIN apa saja).' };
        }
        return {
          success: true,
          data: {
            token: 'DEMO_TOKEN_' + found.Username,
            user: { username: found.Username, role: found.Role, nama: found.Nama_Petugas, darurat: false }
          }
        };
      }

      if (action === 'auth.loginGoogle') {
        const idToken = String(data.idToken || '').trim();
        if (!idToken) return { success: false, message: 'Token Google tidak valid.' };
        let email = '';
        try {
          const parts = idToken.split('.');
          if (parts.length >= 2) {
            const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
            const payload = JSON.parse(atob(b64));
            email = String(payload.email || '').trim().toLowerCase();
          }
        } catch (e) {}
        if (!email) return { success: false, message: 'Gagal membaca email dari token Google.' };
        const found = db.users.find(function (x) {
          return x.Status_Aktif === 'Aktif' && (
            String(x.Email || '').trim().toLowerCase() === email ||
            String(x.Username || '').trim().toLowerCase() === email
          );
        });
        if (!found) {
          return { success: false, message: 'Email ' + email + ' belum terdaftar pada akun Admin / Petugas. Silakan minta Administrator mendaftarkan email ini di Manajemen Pengguna.' };
        }
        return {
          success: true,
          data: {
            token: 'DEMO_TOKEN_' + found.Username,
            user: { username: found.Username, role: found.Role, nama: found.Nama_Petugas, email: email, darurat: false }
          },
          message: 'Login Google berhasil.'
        };
      }

      if (action === 'auth.logout') return { success: true, data: null };
      if (action === 'auth.gantiSandi') {
        if (!data.pinLama || !data.pinBaru || String(data.pinBaru).length < 4) {
          return { success: false, message: 'Password lama wajib diisi dan password baru minimal 4 karakter.' };
        }
        const curName = String(token || '').replace('DEMO_TOKEN_', '');
        const found = db.users.find(function (x) { return x.Username === curName; }) || db.users[0];
        if (data.namaBaru && found) {
          found.Nama_Petugas = String(data.namaBaru).trim();
          saveDb(db);
        }
        return {
          success: true,
          data: {
            token: 'DEMO_TOKEN_' + found.Username,
            user: { username: found.Username, role: found.Role, nama: found.Nama_Petugas, darurat: false }
          },
          message: 'Profil & Password berhasil diperbarui (Simulasi)!'
        };
      }
      if (action === 'panggilBantuan') return { success: true, data: { timestamp: new Date().toISOString() }, message: 'Petugas dipanggil (Simulasi).' };

      if (action === 'verifikasi') {
        const all = db.ptsp.concat(db.sidang).concat(db.pimpinan || []);
        const f = all.find(function (x) { return x.ID_Tiket === data.id; });
        if (!f) return { success: false, message: 'Tiket tidak ditemukan.' };
        const isPtsp = f.ID_Tiket.indexOf('PTSP-') === 0;
        const isPimpinan = f.ID_Tiket.indexOf('PMN-') === 0;
        return {
          success: true,
          data: {
            valid: true,
            ID_Tiket: f.ID_Tiket,
            Nomor_Antrean: f.Nomor_Antrean,
            Nama_Lengkap: f.Nama_Lengkap,
            Jalur: isPimpinan ? 'PIMPINAN' : (isPtsp ? 'PTSP' : 'SIDANG'),
            Tujuan: isPimpinan ? ('Menghadap ' + f.Pejabat_Tujuan) : (isPtsp ? ('Loket ' + f.Loket_Tujuan) : (f.Nomor_Perkara + ' (' + f.Ruang_Sidang + ')')),
            Status: (isPtsp || isPimpinan) ? f.Status_Layanan : f.Status_Kehadiran,
            Waktu_Masuk: f.Waktu_Masuk,
            Waktu_Keluar: f.Waktu_Keluar || ''
          }
        };
      }

      if (action === 'pantau.boot') {
        return {
          success: true,
          data: {
            tanggal: ymd,
            ptsp: db.ptsp.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).map(function (r) { return Object.assign({ jalur: 'PTSP' }, r); }),
            sidang: db.sidang.filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).map(function (r) { return Object.assign({ jalur: 'SIDANG' }, r); }),
            pimpinan: (db.pimpinan || []).filter(function (r) { return isSameLocalDay(r.Waktu_Masuk, ymd); }).map(function (r) { return Object.assign({ jalur: 'PIMPINAN' }, r); }),
            jadwal: db.jadwal.filter(function (j) { return j.Tanggal === ymd && j.Status_Jadwal !== 'Dihapus'; }),
            serverWib: new Date().toISOString()
          }
        };
      }

      if (action === 'tamu.ubahStatus') {
        const list = data.jalur === 'PTSP' ? db.ptsp : (data.jalur === 'PIMPINAN' ? (db.pimpinan || []) : db.sidang);
        const item = list.find(function (r) { return r.ID_Tiket === data.idTiket; });
        if (!item) return { success: false, message: 'Tiket tidak ditemukan.' };
        if (data.jalur === 'PTSP' || data.jalur === 'PIMPINAN') item.Status_Layanan = data.status;
        else {
          item.Status_Kehadiran = data.status;
          if (data.ruangSidang) item.Ruang_Sidang = data.ruangSidang;
        }
        if (data.status === 'Selesai' && data.autoCheckout) item.Waktu_Keluar = new Date().toISOString();
        saveDb(db);
        return { success: true, data: item, message: 'Status diperbarui.' };
      }

      if (action === 'tamu.checkout') {
        const list = (data.jalur === 'PIMPINAN' || String(data.idTiket).indexOf('PMN-') === 0) ? (db.pimpinan || []) : ((data.jalur === 'PTSP' || String(data.idTiket).indexOf('PTSP-') === 0) ? db.ptsp : db.sidang);
        const item = list.find(function (r) { return r.ID_Tiket === data.idTiket; });
        if (!item) return { success: false, message: 'Tiket tidak ditemukan.' };
        item.Waktu_Keluar = new Date().toISOString();
        if (item.Status_Layanan !== undefined) item.Status_Layanan = 'Selesai';
        if (item.Status_Kehadiran !== undefined) item.Status_Kehadiran = 'Selesai';
        saveDb(db);
        return { success: true, data: item, message: 'Check-out berhasil.' };
      }

      if (action === 'admin.dashboard') {
        const start = data.start ? String(data.start).slice(0, 10) : '';
        const end = data.end ? String(data.end).slice(0, 10) : '';
        const inRange = function (iso) {
          if (!iso) return false;
          const d = String(iso).slice(0, 10);
          if (start && d < start) return false;
          if (end && d > end) return false;
          return true;
        };

        const rawPtsp = Array.isArray(db.ptsp) ? db.ptsp : [];
        const rawSidang = Array.isArray(db.sidang) ? db.sidang : [];
        const rawPimpinan = Array.isArray(db.pimpinan) ? db.pimpinan : [];

        const ptsp = (data.jalur === 'SIDANG' || data.jalur === 'PIMPINAN') ? [] : rawPtsp.filter(function (r) { return inRange(r.Waktu_Masuk); });
        const sidang = (data.jalur === 'PTSP' || data.jalur === 'PIMPINAN') ? [] : rawSidang.filter(function (r) { return inRange(r.Waktu_Masuk); });
        const pimpinan = (data.jalur === 'PTSP' || data.jalur === 'SIDANG') ? [] : rawPimpinan.filter(function (r) { return inRange(r.Waktu_Masuk); });

        const dailyMap = {};
        ptsp.forEach(function (r) {
          const d = String(r.Waktu_Masuk || '').slice(0, 10);
          if (!dailyMap[d]) dailyMap[d] = { tanggal: d, ptsp: 0, sidang: 0 };
          dailyMap[d].ptsp++;
        });
        sidang.forEach(function (r) {
          const d = String(r.Waktu_Masuk || '').slice(0, 10);
          if (!dailyMap[d]) dailyMap[d] = { tanggal: d, ptsp: 0, sidang: 0 };
          dailyMap[d].sidang++;
        });
        const loketDist = {};
        try {
          const parsedLoket = JSON.parse(db.pengaturan.LOKET_PTSP_JSON || '[]');
          if (Array.isArray(parsedLoket)) {
            parsedLoket.forEach(function (l) { if (l && l.kode) loketDist[l.kode] = 0; });
          }
        } catch (e) {}
        ptsp.forEach(function (r) { loketDist[r.Loket_Tujuan] = (loketDist[r.Loket_Tujuan] || 0) + 1; });
        const peranDist = {};
        sidang.forEach(function (r) { peranDist[r.Peran_Sidang] = (peranDist[r.Peran_Sidang] || 0) + 1; });
        pimpinan.forEach(function (r) {
          const d = String(r.Waktu_Masuk || '').slice(0, 10);
          if (!dailyMap[d]) dailyMap[d] = { tanggal: d, ptsp: 0, sidang: 0, pimpinan: 0 };
          dailyMap[d].pimpinan = (dailyMap[d].pimpinan || 0) + 1;
        });
        const combined = ptsp.map(function (r) { return Object.assign({ jalur: 'PTSP' }, r); })
          .concat(sidang.map(function (r) { return Object.assign({ jalur: 'SIDANG' }, r); }))
          .concat(pimpinan.map(function (r) { return Object.assign({ jalur: 'PIMPINAN' }, r); }))
          .sort(function (a, b) { return new Date(b.Waktu_Masuk) - new Date(a.Waktu_Masuk); });
        return {
          success: true,
          data: {
            kpi: { totalPengunjung: ptsp.length + sidang.length + pimpinan.length, totalPtsp: ptsp.length, totalSidang: sidang.length, totalPimpinan: pimpinan.length, rataDurasiMenit: 11.4 },
            trenHarian: Object.keys(dailyMap).sort().map(function (k) { return dailyMap[k]; }),
            loketDist: loketDist,
            peranDist: peranDist,
            riwayat: combined
          }
        };
      }

      if (action === 'jadwal.list') return { success: true, data: db.jadwal.filter(function (j) { return j.Status_Jadwal !== 'Dihapus'; }) };
      if (action === 'jadwal.simpan') {
        const id = data.ID_Jadwal || ('JDW-' + String(Date.now()).slice(-4));
        const idx = db.jadwal.findIndex(function (j) { return j.ID_Jadwal === id; });
        const obj = { ID_Jadwal: id, Tanggal: data.Tanggal || ymd, Nomor_Perkara: data.Nomor_Perkara, Ruang_Sidang: data.Ruang_Sidang, Agenda: data.Agenda || '', Status_Jadwal: data.Status_Jadwal || 'Aktif' };
        if (idx > -1) db.jadwal[idx] = obj;
        else db.jadwal.push(obj);
        saveDb(db);
        return { success: true, data: obj, message: 'Jadwal disimpan.' };
      }
      if (action === 'jadwal.hapus') {
        db.jadwal = db.jadwal.filter(function (j) { return j.ID_Jadwal !== data.ID_Jadwal; });
        saveDb(db);
        return { success: true, data: null, message: 'Jadwal dihapus.' };
      }

      if (action === 'users.list') return { success: true, data: db.users };
      if (action === 'users.simpan') {
        const u = String(data.Username || '').trim().toLowerCase();
        if (!u || !data.Nama_Petugas) return { success: false, message: 'Username dan Nama Petugas wajib diisi.' };
        const idx = db.users.findIndex(function (x) { return String(x.Username).toLowerCase() === u; });
        if (idx === -1 && (!data.pinBaru || String(data.pinBaru).length < 4)) {
          return { success: false, message: 'PIN / Sandi minimal 4 karakter untuk pengguna baru.' };
        }
        const obj = {
          Username: u,
          Nama_Petugas: String(data.Nama_Petugas).trim(),
          Email: String(data.Email || '').trim().toLowerCase(),
          Role: data.Role || 'PTSP',
          Status_Aktif: data.Status_Aktif || 'Aktif'
        };
        if (idx > -1) db.users[idx] = obj;
        else db.users.push(obj);
        saveDb(db);
        return { success: true, data: db.users, message: 'Data pengguna "' + u + '" berhasil disimpan.' };
      }
      if (action === 'users.hapus') {
        const u = String(data.Username || data.username || '').trim().toLowerCase();
        if (!u) return { success: false, message: 'Username wajib diisi.' };
        if (u === 'admin') return { success: false, message: 'Akun Administrator Utama (admin) dilindungi dan tidak dapat dihapus.' };
        const actor = window.ApiClient.getUser();
        if (actor && actor.username && actor.username.toLowerCase() === u) {
          return { success: false, message: 'Anda tidak dapat menghapus akun Anda sendiri saat sedang aktif.' };
        }
        const initLen = db.users.length;
        db.users = db.users.filter(function (x) { return String(x.Username).toLowerCase() !== u; });
        if (db.users.length === initLen) {
          return { success: false, message: 'Pengguna "' + u + '" tidak ditemukan.' };
        }
        saveDb(db);
        return { success: true, data: db.users, message: 'Pengguna "' + u + '" berhasil dihapus.' };
      }
      if (action === 'users.cabutSesi') return { success: true, message: 'Sesi pengguna ' + data.username + ' dicabut (Simulasi).' };

      if (action === 'pengaturan.get') {
        return {
          success: true,
          data: {
            pengaturan: db.pengaturan,
            rahasia: { WA_GATEWAY_TOKEN: { ada: false, samar: '' }, WA_GATEWAY_URL: { ada: false, samar: '' }, SIPP_SYNC_KEY: { ada: false, samar: '' } },
            printer: db.printer,
            templates: db.templates
          }
        };
      }
      if (action === 'pengaturan.simpan') {
        Object.assign(db.pengaturan, data);
        saveDb(db);
        return { success: true, data: db.pengaturan, message: 'Pengaturan disimpan.' };
      }
      if (action === 'loket.simpan') {
        const list = Array.isArray(data.loketList) ? data.loketList : [];
        if (!list.length) return { success: false, message: 'Minimal harus ada 1 loket layanan aktif.' };
        db.pengaturan.LOKET_PTSP_JSON = JSON.stringify(list);
        saveDb(db);
        return { success: true, data: list, message: 'Daftar loket layanan PTSP berhasil diperbarui (' + list.length + ' loket).' };
      }
      if (action === 'peran.simpan') {
        const list = Array.isArray(data.peranList) ? data.peranList : [];
        if (!list.length) return { success: false, message: 'Minimal harus ada 1 sebutan pihak aktif.' };
        db.pengaturan.PERAN_SIDANG_JSON = JSON.stringify(list);
        saveDb(db);
        return { success: true, data: list, message: 'Daftar sebutan pihak berhasil diperbarui (' + list.length + ' peran).' };
      }
      if (action === 'ruang.simpan') {
        const list = Array.isArray(data.ruangList) ? data.ruangList : [];
        if (!list.length) return { success: false, message: 'Minimal harus ada 1 ruang sidang aktif.' };
        db.pengaturan.RUANG_SIDANG_JSON = JSON.stringify(list);
        saveDb(db);
        return { success: true, data: list, message: 'Daftar ruang sidang berhasil diperbarui (' + list.length + ' ruang).' };
      }
      if (action === 'logo.simpan') {
        if (data.reset) {
          db.pengaturan.LOGO_URL = '';
          saveDb(db);
          return { success: true, data: { LOGO_URL: '' }, message: 'Logo dikembalikan ke lambang bawaan.' };
        }
        const val = data.logoBase64 || data.logoUrl || '';
        if (!val) return { success: false, message: 'Unggah file gambar atau masukkan URL logo.' };
        db.pengaturan.LOGO_URL = val;
        saveDb(db);
        return { success: true, data: { LOGO_URL: val }, message: 'Logo pengadilan berhasil diperbarui!' };
      }
      if (action === 'rahasia.simpan') return { success: true, data: { WA_GATEWAY_TOKEN: { ada: true, samar: 'DEMO••••••XYZ' } }, message: 'Rahasia disimpan (Simulasi).' };
      if (action === 'wa.cekStatus') {
        const hasToken = !!(db.pengaturan && (db.pengaturan.WA_GATEWAY_TOKEN || localStorage.getItem('WA_GATEWAY_TOKEN_DEMO')));
        return {
          success: true,
          data: {
            configured: hasToken,
            status: hasToken,
            connected: hasToken,
            device: hasToken ? '0812-3456-7890 (PTUN Palembang)' : '-',
            device_status: hasToken ? 'connect' : 'unconfigured',
            expired: hasToken ? '2026-12-31' : '-',
            messages: hasToken ? 450 : 0,
            quota: hasToken ? 1000 : 0,
            package: hasToken ? 'Pro Business' : '-',
            message: hasToken ? 'WhatsApp Gateway Fonnte aktif & terhubung.' : 'Token Fonnte belum diatur di Script Properties.'
          },
          message: 'Status Fonnte Gateway diperbarui.'
        };
      }
      if (action === 'wa.testKirim') {
        const noHp = (data && data.noHp) ? String(data.noHp).trim() : '';
        if (!noHp) return { success: false, message: 'Nomor WhatsApp tujuan wajib diisi.' };
        return {
          success: true,
          data: {
            target: [noHp],
            status: true,
            detail: 'Pesan uji coba terkirim (Simulasi Demo)'
          },
          message: 'Pesan uji coba WhatsApp berhasil dikirim ke ' + noHp + ' (Mode Simulasi)!'
        };
      }
      if (action === 'notif.config.get') {
        return {
          success: true,
          data: {
            waAktif: db.pengaturan.NOTIF_WA_AKTIF !== 'TIDAK',
            hasToken: true,
            events: [
              { key: 'PENDAFTARAN_PTSP', aktif: true, label: 'Tiket Pendaftaran Tamu PTSP', pesan: '🎫 *TIKET ANTREAN PTSP*\n*{institusi}*\n\nHalo Bapak/Ibu *{nama}*,\nTiket antrean PTSP Anda telah terbit:\n\n📌 *Nomor Antrean:* *{nomor}*\n🏢 *Layanan/Loket:* {loket}\n📝 *Keperluan:* {keperluan}\n⏰ *Waktu Masuk:* {waktu} WIB\n👥 *Antrean di Depan:* {antreanDepan} orang\n\nMohon menunggu dengan tertib di ruang tunggu PTSP.\n\nSalam hormat,\n*{institusi}*' },
              { key: 'PENDAFTARAN_SIDANG', aktif: true, label: 'Konfirmasi Kehadiran Sidang', pesan: '⚖️ *BUKTI KEHADIRAN PERSIDANGAN*\n*{institusi}*\n\nHalo Bapak/Ibu *{nama}*,\nKehadiran sidang Anda telah berhasil tercatat:\n\n📌 *Nomor Antrean:* *{nomor}*\n⚖️ *Nomor Perkara:* *{perkara}*\n👤 *Peran Sidang:* {peran}\n📋 *Agenda:* {agenda}\n🏛️ *Ruang:* Menunggu Panggilan\n\nSalam hormat,\n*{institusi}*' },
              { key: 'PANGGILAN_PTSP', aktif: true, label: 'Panggilan Menuju Loket PTSP', pesan: '🔔 *PANGGILAN ANTREAN PTSP*\n*{institusi}*\n\nKepada Yth. *{nama}*,\nNomor antrean: *{nomor}*\n🏢 *Dipersilakan menuju:* *{loket}*\n\nTerima kasih.' },
              { key: 'PANGGILAN_SIDANG', aktif: true, label: 'Panggilan Masuk Ruang Sidang', pesan: '⚖️ *PANGGILAN RUANG SIDANG*\n*{institusi}*\n\nPerkara: *{perkara}*\n👤 *Pihak:* {nama} ({peran})\n🏛️ *Ruangan:* *{ruang}*\n📋 *Agenda:* {agenda}\n\nSilakan segera memasuki ruangan sidang.' }
            ]
          }
        };
      }
      if (action === 'notif.config.simpan') {
        db.pengaturan.NOTIF_WA_AKTIF = data.NOTIF_WA_AKTIF || 'YA';
        saveDb(db);
        return { success: true, message: 'Pengaturan notifikasi berhasil disimpan.' };
      }
      if (action === 'notif.antrian.list') {
        if (!db.antrianNotif) {
          db.antrianNotif = [
            { AntrianID: 'ANT-20261119-001', Kanal: 'WA', Tujuan: '081234567890', NamaPenerima: 'M. Rasyid Ridho', Subjek: 'Tiket PTSP', Pesan: 'Tiket P-001 Loket e-Court', Event: 'PENDAFTARAN_PTSP', Status: 'Terkirim', Percobaan: 1, Respon: 'OK', DibuatPada: new Date().toISOString() },
            { AntrianID: 'ANT-20261119-002', Kanal: 'WA', Tujuan: '081122334455', NamaPenerima: 'Dr. Hendra Wijaya', Subjek: 'Panggilan Sidang', Pesan: 'Panggilan Perkara 24/G/2026 ke Ruang Sidang Utama', Event: 'PANGGILAN_SIDANG', Status: 'Terkirim', Percobaan: 1, Respon: 'OK', DibuatPada: new Date().toISOString() }
          ];
          saveDb(db);
        }
        return { success: true, data: db.antrianNotif };
      }
      if (action === 'notif.antrian.proses') {
        return { success: true, data: { proses: 0, sukses: 0 }, message: 'Seluruh antrean notifikasi telah berhasil diproses.' };
      }
      if (action === 'crm.list') {
        if (!db.crmKontak) {
          db.crmKontak = [
            { KontakID: 'KTK-20261119-01', Nama: 'M. Rasyid Ridho, S.Kom.', NoWA: '081234567890', Segmen: 'PTSP', StatusWA: 'Terdaftar', JumlahPesan: 4, TerakhirDihubungi: new Date().toISOString(), Catatan: 'Kuasa Hukum e-Court' },
            { KontakID: 'KTK-20261119-02', Nama: 'Dr. Hendra Wijaya, S.H.', NoWA: '081122334455', Segmen: 'Sidang', StatusWA: 'Terdaftar', JumlahPesan: 6, TerakhirDihubungi: new Date().toISOString(), Catatan: 'Advokat TUN' },
            { KontakID: 'KTK-20261119-03', Nama: 'Nurul Hidayati', NoWA: '085266778899', Segmen: 'PTSP', StatusWA: 'Terdaftar', JumlahPesan: 2, TerakhirDihubungi: new Date().toISOString(), Catatan: 'Masyarakat Umum' },
            { KontakID: 'KTK-20261119-04', Nama: 'Budi Santoso, S.Sos.', NoWA: '081377889900', Segmen: 'Sidang', StatusWA: 'Terdaftar', JumlahPesan: 3, TerakhirDihubungi: new Date().toISOString(), Catatan: 'Tergugat BPN' }
          ];
          saveDb(db);
        }
        return { success: true, data: db.crmKontak };
      }
      if (action === 'crm.sync') {
        return { success: true, data: { inserted: 2, updated: 3, totalKontak: 5 }, message: 'Sinkronisasi kontak dari data pengunjung berhasil!' };
      }
      if (action === 'crm.validate') {
        return { success: true, data: { registered: ['081234567890', '081122334455', '085266778899'], notRegistered: [] }, message: 'Validasi nomor WhatsApp berhasil: 3 nomor terdaftar aktif di WhatsApp.' };
      }
      if (action === 'blast.kirim') {
        return { success: true, data: { blastId: 'BLW-20261119-01', total: 4, terkirim: 4, gagal: 0 }, message: 'Siaran broadcast berhasil dikirim ke 4 kontak sasaran!' };
      }
      if (action === 'blast.list') {
        return {
          success: true,
          data: [
            { BlastID: 'BLW-20261119-01', Judul: 'Sosialisasi e-Court & Jadwal Pelayanan', Sasaran: 'SEMUA', Total: 4, Terkirim: 4, Gagal: 0, Status: 'Selesai', Tanggal: todayYmd() }
          ]
        };
      }
      if (action === 'printer.simpan') { db.printer = data; saveDb(db); return { success: true, data: db.printer, message: 'Printer disimpan.' }; }
      if (action === 'struk.simpan') {
        const t = db.templates.find(function (x) { return x.ID_Template === data.ID_Template; });
        if (t) {
          let hist = [];
          try { hist = JSON.parse(t.Riwayat_JSON || '[]'); } catch (e) {}
          hist.unshift({ versi: t.Versi, waktu: t.Updated_At, isi: t.Isi_Direktif });
          t.Riwayat_JSON = JSON.stringify(hist.slice(0, 10));
          t.Isi_Direktif = data.Isi_Direktif;
          t.Versi = Number(t.Versi || 1) + 1;
          t.Updated_At = new Date().toISOString();
          saveDb(db);
        }
        return { success: true, data: db.templates, message: 'Template disimpan.' };
      }
      if (action === 'struk.reset' || action === 'struk.pulihkan') return { success: true, data: db.templates, message: 'Template dipulihkan.' };
      if (action === 'migrasi.pindai') return { success: true, data: { dryRun: true, sourceTitle: 'Database Lama (Simulasi)', results: [{ sheet: 'Tamu_PTSP', inserted: 12, updated: 0, skipped: 2 }, { sheet: 'Tamu_Sidang', inserted: 8, updated: 1, skipped: 0 }] }, message: 'Simulasi Dry-Run selesai.' };
      if (action === 'migrasi.eksekusi') return { success: true, data: { dryRun: false, sourceTitle: 'Database Lama (Simulasi)', results: [{ sheet: 'Tamu_PTSP', inserted: 12, updated: 0, skipped: 2 }, { sheet: 'Tamu_Sidang', inserted: 8, updated: 1, skipped: 0 }] }, message: 'Simulasi Delta-Sync selesai.' };

      return { success: false, message: 'Action demo tidak tersedia: ' + action };
    }

    return { handle: handle };
  })();

  // ==========================================================================
  // TURBO v3.1 (gas-scale-turbo2 §4.7): Pustaka berat (Chart.js, QRCode) TIDAK
  // lagi dimuat di semua halaman — dimuat sekali saat pertama dibutuhkan.
  // ==========================================================================
  const _libPromises = {};
  function muatLib(url, sudahAda) {
    if (sudahAda()) return Promise.resolve(true);
    if (_libPromises[url]) return _libPromises[url];
    _libPromises[url] = new Promise(function (resolve) {
      const sc = document.createElement('script');
      sc.src = url;
      sc.defer = true;
      sc.onload = function () { resolve(true); };
      sc.onerror = function () { delete _libPromises[url]; resolve(false); };
      document.head.appendChild(sc);
    });
    return _libPromises[url];
  }
  window.EtamuLib = {
    chart: function () { return muatLib('https://cdn.jsdelivr.net/npm/chart.js@4.4.3/dist/chart.umd.min.js', function () { return typeof window.Chart === 'function'; }); },
    qr: function () { return muatLib('https://cdn.jsdelivr.net/npm/qrcode-generator@2.0.4/dist/qrcode.js', function () { return typeof window.qrcode === 'function'; }); }
  };

  // Hangatkan server GAS: ping ringan saat halaman dibuka (maks 1x / 4 menit
  // per tab) agar panggilan boot pertama tidak menanggung cold-start penuh.
  try {
    const _wTs = Number(sessionStorage.getItem('etamu_warm_ts') || 0);
    if (!isDemoMode() && Date.now() - _wTs > 240000) {
      sessionStorage.setItem('etamu_warm_ts', String(Date.now()));
      const _gu = getGasUrl();
      if (_gu) fetch(_gu + (_gu.indexOf('?') > -1 ? '&' : '?') + 'action=ping', { mode: 'no-cors' }).catch(function () {});
    }
  } catch (e) {}

  return {
    isDemoMode: isDemoMode,
    getGasUrl: getGasUrl,
    getToken: getToken,
    getUser: getUser,
    setSession: setSession,
    swrGet: swrGet,
    swrSet: swrSet,
    swrClearPrefix: swrClearPrefix,
    call: call,
    callBatched: callBatched
  };
})();
