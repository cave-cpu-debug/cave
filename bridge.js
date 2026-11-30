// Bridge: runs the Cave platform outside Claude.
// It gives the app the same small data API it uses inside Claude (collections of JSON documents),
// backed by one Supabase table `docs (col, id, data)`, plus team sign-in and image uploads.
(function () {
  "use strict";
  var cfg = window.CAVE_CONFIG || {};
  var configured = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && cfg.supabaseUrl.indexOf("YOUR_") !== 0);
  var sb = null;
  var colListeners = {};   // col -> Set(fn)
  var docListeners = {};   // "col/id" -> Set(fn)
  var cache = {};          // col -> [{id, data}]
  var META = { fromCache: false, hasPendingWrites: false };

  function rid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, "").slice(0, 20);
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function mapErr(e) {
    var msg = (e && e.message) || "error";
    var code = (e && (e.code === "42501" || e.code === "P0001" || /row-level security|permission|cave:/i.test(msg))) ? "invalid_argument" : "unavailable";
    return { code: code, message: msg };
  }
  function docSnap(id, row) {
    return { id: id, exists: !!row, data: function () { return row ? row.data : undefined; }, metadata: META };
  }
  function colSnap(rows) {
    var docs = rows.map(function (r) { return docSnap(r.id, r); });
    return { docs: docs, size: docs.length, empty: !docs.length, metadata: META, docChanges: function () { return []; } };
  }
  var pending = {};
  function refresh(col) {
    if (!sb) return;
    if (pending[col]) return pending[col];
    pending[col] = sb.from("docs").select("id,data").eq("col", col).then(function (res) {
      pending[col] = null;
      if (res.error) { console.error(res.error); return; }
      var rows = res.data || [];
      cache[col] = rows;
      (colListeners[col] || new Set()).forEach(function (f) { try { f(colSnap(rows)); } catch (e) { console.error(e); } });
      Object.keys(docListeners).forEach(function (k) {
        if (k.indexOf(col + "/") !== 0) return;
        var id = k.slice(col.length + 1);
        var row = rows.find(function (r) { return r.id === id; });
        docListeners[k].forEach(function (f) { try { f(docSnap(id, row)); } catch (e) { console.error(e); } });
      });
    });
    return pending[col];
  }
  function docRef(col, id) {
    return {
      id: id, path: col + "/" + id,
      get: function () {
        return sb.from("docs").select("id,data").eq("col", col).eq("id", id).maybeSingle().then(function (res) {
          if (res.error) throw mapErr(res.error);
          return docSnap(id, res.data);
        });
      },
      set: function (data) {
        return sb.from("docs").upsert({ col: col, id: id, data: data, updated_at: new Date().toISOString() }).then(function (res) {
          if (res.error) throw mapErr(res.error);
          refresh(col);
        });
      },
      update: function (data) {
        var row = (cache[col] || []).find(function (r) { return r.id === id; });
        return this.set(Object.assign({}, row ? row.data : {}, data));
      },
      delete: function () {
        // a delete the rules refuse removes 0 rows without an error, so ask for the deleted row back and check
        return sb.from("docs").delete().eq("col", col).eq("id", id).select("id").then(function (res) {
          if (res.error) throw mapErr(res.error);
          refresh(col);
          if (!res.data || !res.data.length) throw { code: "invalid_argument", message: "cave: delete not allowed" };
        });
      },
      onSnapshot: function (next) {
        var k = col + "/" + id;
        (docListeners[k] = docListeners[k] || new Set()).add(next);
        refresh(col);
        return function () { docListeners[k].delete(next); };
      }
    };
  }
  function colRef(col) {
    return {
      path: col,
      doc: function (id) { return docRef(col, id || rid()); },
      add: function (data) { var r = docRef(col, rid()); return r.set(data).then(function () { return r; }); },
      onSnapshot: function (next) {
        (colListeners[col] = colListeners[col] || new Set()).add(next);
        refresh(col);
        return function () { colListeners[col].delete(next); };
      }
    };
  }
  var db = {
    collection: colRef,
    doc: function (p) { var parts = String(p).split("/"); return docRef(parts[0], parts[1]); }
  };
  var assets = {
    upload: function (file) {
      var ext = ((file.name || "").split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
      var path = Date.now() + "-" + rid().slice(0, 8) + "." + ext;
      return sb.storage.from("works").upload(path, file, { contentType: file.type || "image/jpeg", upsert: false }).then(function (res) {
        if (res.error) throw { code: "unavailable", message: res.error.message };
        var pub = sb.storage.from("works").getPublicUrl(path);
        return { id: path, url: pub.data.publicUrl, sizeBytes: file.size, contentType: file.type };
      });
    },
    delete: function (id) {
      if (!/^\d+-[a-z0-9]+\.[a-z0-9]+$/.test(String(id))) return Promise.resolve();
      return sb.storage.from("works").remove([id]);
    }
  };

  var resolveDb;
  var dbReady = new Promise(function (r) { resolveDb = r; });
  window.claude = {
    use: function (name) {
      if (name === "db") return dbReady.then(function () { return db; });
      if (name === "assets") return dbReady.then(function () { return assets; });
      return Promise.resolve(null);
    }
  };

  function el(html) { var t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; }
  var overlay;
  function showLogin(message) {
    if (!overlay) {
      overlay = el(
        '<div id="caveLogin" style="position:fixed;inset:0;z-index:100;display:grid;place-items:center;padding:24px;' +
        'background:radial-gradient(900px 380px at 50% 110%,rgba(255,106,31,.28),transparent 70%),#0A0A0A;color:#F3F1EE;font-family:\'IBM Plex Sans Arabic\',Tahoma,sans-serif;direction:rtl">' +
        '<form id="caveLoginForm" style="width:min(380px,100%);display:grid;gap:12px;text-align:center">' +
        '<img src="cave-logo.png" alt="Cave" style="height:42px;width:auto;margin:0 auto 6px">' +
        '<div style="color:#9A9690;font-size:14px;margin-bottom:8px">منصة السيلز والعملاء وخطط النمو</div>' +
        '<input id="caveEmail" type="email" autocomplete="username" required placeholder="الإيميل" dir="ltr" style="font:inherit;padding:12px 14px;border-radius:12px;border:1px solid #2B2B2B;background:#151515;color:#F3F1EE;text-align:right">' +
        '<input id="cavePass" type="password" autocomplete="current-password" required placeholder="الباسورد" dir="ltr" style="font:inherit;padding:12px 14px;border-radius:12px;border:1px solid #2B2B2B;background:#151515;color:#F3F1EE;text-align:right">' +
        '<button id="caveGo" type="submit" style="font:inherit;font-weight:600;padding:12px;border-radius:12px;border:1px solid #FF7A2F;background:linear-gradient(180deg,#FF7A2F,#E4540F);color:#fff;cursor:pointer">دخول</button>' +
        '<p id="caveMsg" style="margin:0;min-height:1.4em;color:#F2705F;font-size:13px"></p>' +
        '<p style="margin:0;color:#6F6B66;font-size:12px">الحسابات بيعملها مدير المنصة من Supabase.</p>' +
        '</form></div>');
      document.body.appendChild(overlay);
      document.getElementById("caveLoginForm").addEventListener("submit", function (e) {
        e.preventDefault();
        var btn = document.getElementById("caveGo"), msg = document.getElementById("caveMsg");
        btn.disabled = true; btn.textContent = "بيدخل…"; msg.textContent = "";
        sb.auth.signInWithPassword({ email: document.getElementById("caveEmail").value.trim(), password: document.getElementById("cavePass").value })
          .then(function (res) {
            btn.disabled = false; btn.textContent = "دخول";
            if (res.error) {
              msg.textContent = /invalid/i.test(res.error.message) ? "الإيميل أو الباسورد غلط." : "مقدرناش ندخل دلوقتي. اتأكد من النت وجرّب تاني.";
              return;
            }
            enter(res.data && res.data.session);
          });
      });
    }
    overlay.hidden = false;
    if (message) {
      var f = document.getElementById("caveLoginForm");
      f.querySelectorAll("input,button").forEach(function (x) { x.hidden = true; });
      document.getElementById("caveMsg").style.color = "#F0A64A";
      document.getElementById("caveMsg").textContent = message;
    }
  }
  var entered = false;
  function enter(session) {
    if (overlay) overlay.hidden = true;
    if (entered) return;
    entered = true;
    // role comes from the account's app_metadata (set by the owner in Supabase); everyone else is a member.
    // Ask the server for the current user so a role granted after sign-in shows up without signing out.
    var meta = (session && session.user && session.user.app_metadata) || {};
    window.CAVE_ROLE = meta.role === "admin" ? "admin" : "member";
    sb.auth.getUser().then(function (r) {
      var m = (r.data && r.data.user && r.data.user.app_metadata) || {};
      var role = m.role === "admin" ? "admin" : "member";
      if (role !== window.CAVE_ROLE) { window.CAVE_ROLE = role; Object.keys(cache).forEach(refresh); }
    }, function () {});
    sb.channel("docs-live").on("postgres_changes", { event: "*", schema: "public", table: "docs" }, function (p) {
      var col = (p.new && p.new.col) || (p.old && p.old.col);
      if (col) refresh(col); else Object.keys(cache).forEach(refresh);
    }).subscribe();
    document.addEventListener("visibilitychange", function () { if (!document.hidden) Object.keys(cache).forEach(refresh); });
    var row = document.querySelector(".top-row");
    if (row && !document.getElementById("caveOut")) {
      var out = el('<button id="caveOut" class="btn ghost" type="button" style="color:#9A9690">خروج</button>');
      out.addEventListener("click", function () { sb.auth.signOut().then(function () { location.reload(); }); });
      row.appendChild(out);
    }
    resolveDb();
  }
  function boot() {
    if (!configured || !window.supabase) {
      showLogin(!window.supabase ? "مفيش اتصال بالنت. افتح المنصة تاني لما النت يرجع." : "المنصة لسه مش متوصّلة بقاعدة البيانات. حط بيانات Supabase في ملف config.js.");
      return;
    }
    sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, { auth: { persistSession: true, autoRefreshToken: true } });
    sb.auth.getSession().then(function (res) {
      if (res.data && res.data.session) enter(res.data.session); else showLogin();
    });
    sb.auth.onAuthStateChange(function (ev) { if (ev === "SIGNED_OUT") location.reload(); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot); else boot();
})();
