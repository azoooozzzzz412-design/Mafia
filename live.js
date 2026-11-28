/* (v37) الاتصال الحي: نكشف الاتصال الميت بسرعة ونرجع بسرعة (صفحات الجوال + شاشة المقدّم)
   المشكلة: لما الجوال ينام أو تتغير شبكته، الاتصال الحي (WebSocket) يموت بصمت. المكتبة ما تدري إلا بعد 25–50 ثانية،
   والجوال «أصم» طول هالوقت: ما يشوف الجولة الجديدة، ولا توصل ضغطته أو اختياره.
   الحل هنا (بدون تغيير بالمكتبة نفسها):
   1) نبضة كل 10 ثواني (كانت 25)، وأي نبضة ما رجع ردها بالمهلة (وما وصلنا أي شي ثاني من السيرفر بعدها) = الاتصال ميت.
      المهلة تتكيّف مع سرعة الشبكة (شبكة بطيئة = مهلة أطول، عشان ما نقطع اتصال حي). ونفحص فورًا (بمهلة أقصر) لما
      اللاعب يرجع للصفحة، أو تتغير الشبكة، أو يضغط/يختار.
   2) الحكم «ميت» نمرره للمكتبة بطريقتها هي (نبضة ثانية والأولى بدون رد)، فهي اللي تقفل وترجع وترجّع القنوات لحالها.
   3) اتصال يتقفل فورًا: المتصفح ينتظر رد السيرفر عشان يقفل الاتصال، والاتصال الميت ما يرد أبد، فالمكتبة كانت تنتظر
      ثانية ونص قبل ما تبدأ ترجع. هنا القفل يُعتبر تم فورًا (والمتصفح يكمل تقفيله بالخلفية).
   4) محاولة اتصال علقت (الشبكة موجودة بس ما يمر منها شي): نلغيها ونبدأ وحدة جديدة.
   لو هالملف ما تحمّل لأي سبب، الصفحات تشتغل مثل قبل بالضبط (بس الرجوع أبطأ).
   ⚠️ يعتمد على مكتبة supabase-js المثبتة (2.119.0): onHeartbeat / sendHeartbeat / heartbeatTimer / خيار transport.
      أي ترقية للمكتبة لازم يعاد معها tools/rt (buzz-suite · buzz-resume · mafia-card-lat). لو اختفت هالخصائص: مثل قبل. */
(function(){
  "use strict";
  var L = window.SahraLive = {};

  /* اتصال WebSocket عادي، بس close() تعتبره مقفل فورًا وتبلّغ صاحبه بنفس اللحظة (بنفس ترتيب القفل العادي) */
  var FAST = null;
  L.transport = function(){
    if(FAST !== null) return FAST || undefined;
    FAST = false;
    try{
      var W = window.WebSocket, rs = null, o = W && W.prototype;
      while(o && !rs){ rs = Object.getOwnPropertyDescriptor(o, "readyState") || null; o = Object.getPrototypeOf(o); }   /* (ممكن يكون معرّف بأب الصنف) */
      if(!W || !rs || typeof rs.get !== "function" || typeof Reflect === "undefined" || typeof Reflect.construct !== "function" || typeof Object.setPrototypeOf !== "function") return undefined;
      var F = function(url, protocols){
        try{ return Reflect.construct(W, protocols === undefined ? [url] : [url, protocols], F); }
        catch(e){ return protocols === undefined ? new W(url) : new W(url, protocols); }   /* متصفح ما يدعم: اتصال عادي */
      };
      F.prototype = Object.create(W.prototype, { constructor: { value: F, writable: true, configurable: true } });
      Object.setPrototypeOf(F, W);
      Object.defineProperty(F.prototype, "readyState", { configurable: true, get: function(){ return this.__shut ? 3 : rs.get.call(this); } });
      F.prototype.close = function(code, reason){
        if(this.__shut) return;
        this.__shut = true;
        try{ if(code === undefined) W.prototype.close.call(this); else W.prototype.close.call(this, code, reason); }catch(e){}
        try{
          var ev; try{ ev = new CloseEvent("close", { code: code || 1000, reason: reason || "", wasClean: true }); }catch(e){ ev = new Event("close"); }
          this.dispatchEvent(ev);
        }catch(e){}
      };
      FAST = F;
    }catch(e){ FAST = false; }
    return FAST || undefined;
  };

  /* إعدادات الاتصال الحي لعميل Supabase: createClient(url, key, { auth: {...}, realtime: SahraLive.options() }) */
  L.options = function(){
    var o = { heartbeatIntervalMs: 10000, reconnectAfterMs: function(n){ return [100, 1000, 2000, 5000][n - 1] || 10000; } };
    var T = L.transport(); if(T) o.transport = T;
    return o;
  };

  /* مراقبة اتصال عميل واحد. opts.base = مهلة النبضة العادية بالملي ثانية (الافتراضي 2500؛ الشاشة تستخدم أطول). يرجّع:
       probe(ms)  فحص فوري: لو الاتصال ما رد خلال ms (الافتراضي = المهلة العادية) نعتبره ميت
       seen()     متى آخر مرة تأكدنا إن الاتصال حي (رد نبضة، أو اللي ينادي mark() لما توصله رسالة)
       mark()     وصلنا شي من السيرفر الحين
       rtt()      زمن الرد المعتاد بالملي ثانية (0 لو ما انقاس للحين)
       ok         false لو المكتبة ما تدعم النبضات (وقتها كل شي هنا ما يسوي شي) */
  L.watch = function(client, opts){
    var rt = client && client.realtime, BASE = Math.max(1500, +(opts && opts.base) || 2500);
    var S = { pend:false, again:false, at:0, due:0, t:null, forced:0, fast:0, rtt:0, seen:0, miss:0 };
    var api = { ok: !!(rt && typeof rt.sendHeartbeat === "function" && typeof rt.onHeartbeat === "function"),
                probe: function(){}, seen: function(){ return S.seen; }, mark: function(){ S.seen = Date.now(); }, rtt: function(){ return S.rtt; } };
    if(!api.ok) return api;
    function is(f){ try{ return typeof rt[f] === "function" && !!rt[f](); }catch(e){ return false; } }
    /* المهلة تتكيّف مع الشبكة: ما نحكم على اتصال بطيء إنه ميت. العادية: الأساس أو 4 مرات زمن الرد المعتاد (الأكبر)،
       والفحص الفوري: المطلوب أو مرتين زمن الرد (الأكبر). والحد 8 ثواني (المكتبة نفسها تحكم بعد 10) */
    /* miss: كل مرة نحكم «ميت» نضاعف المهلة الجاية (لين 8 ثواني)، وترجع تنزل لما الردود ترجع سريعة. بدونه شبكة ردّها
       أبطأ من المهلة ما تتعلّم أبد (نقطع قبل ما يوصل الرد فما ينقاس) وتبقى تعيد الاتصال كل شوي */
    function regular(){ return Math.min(8000, Math.max(BASE * (1 << S.miss), 4 * S.rtt + 300)); }
    function quick(ms){ return Math.min(8000, Math.max(ms * (1 << S.miss), 2 * S.rtt + 150)); }
    /* نبضة بدون رد بالمهلة. لو وصلنا أي شي من السيرفر بعد ما أرسلناها (رسالة أو تأكيد) فالاتصال حي والرد بس متأخر:
       نصبر مهلة ثانية. وإلا الاتصال ميت: نبضة ثانية والأولى بدون رد = المكتبة تعتبره انقطاع، تقفل وترجع.
       مرة كل 8 ثواني بالكثير (شبكة بطيئة جدًا ما نخليها تعيد الاتصال بحلقة) */
    /* فيه نبضة فعلًا بالطريق؟ نسأل المكتبة نفسها: لو الاتصال انقفل ورجع لحاله ما يوصلنا خبر، ونبضتنا القديمة ما عاد لها معنى */
    function pending(){ try{ var r = rt.pendingHeartbeatRef; return r === undefined ? S.pend : r != null; }catch(e){ return S.pend; } }
    function late(){
      S.t = null;
      if(!S.pend) return;
      if(!is("isConnected") || !pending()){ S.pend = false; return; }   /* الاتصال مقطوع (المكتبة ترجّعه) أو تبدّل: ما فيه شي نحكم عليه */
      if(S.seen > S.at && !S.again){ S.again = true; S.due = Date.now() + regular(); S.t = setTimeout(late, regular()); return; }
      if(Date.now() - S.forced < 8000) return;
      S.forced = Date.now(); S.miss = Math.min(2, S.miss + 1);
      try{ rt.sendHeartbeat(); }catch(e){}
      /* بعد ثانيتين (الاتصال الجديد غالبًا قام) نقيس رده: لو سريع فالشبكة سليمة والقطع كان صح، فالمهلة ترجع لأصلها على طول */
      setTimeout(function(){ api.probe(); }, 2000);
    }
    /* موعد الحكم على النبضة اللي بالطريق: ms من وقت إرسالها. لو فيه موعد أقرب يبقى هو (نقصّر وما نطوّل) */
    function arm(ms){
      var due = S.at + ms;
      if(S.t && S.due <= due) return;
      clearTimeout(S.t); S.due = due; S.t = setTimeout(late, Math.max(20, due - Date.now()));
    }
    /* قبل ما نرسل نبضة من عندنا نوقف موعد نبضة المكتبة الدورية (هي تعيد ضبطه لما يوصل الرد). بدونه: لو جا موعدها
       ونبضتنا لسا بالطريق، المكتبة تحسبها «بدون رد» وتقطع اتصال سليم. لو ما قدرنا نوقفه (مكتبة مختلفة) ما نرسل. */
    function hold(){
      try{
        var t = rt.heartbeatTimer;
        if(t === undefined && rt.socketAdapter && typeof rt.socketAdapter.getSocket === "function") t = rt.socketAdapter.getSocket().heartbeatTimer;
        if(t === undefined) return false;
        clearTimeout(t); return true;
      }catch(e){ return false; }
    }
    try{
      rt.onHeartbeat(function(st, ms){
        clearTimeout(S.t); S.t = null;
        if(st === "sent"){ S.pend = true; S.again = false; S.at = Date.now(); arm(S.fast ? quick(S.fast) : regular()); S.fast = 0; return; }
        S.pend = false;
        if(st === "ok"){
          S.seen = Date.now();
          var d = typeof ms === "number" && ms >= 0 ? ms : S.seen - S.at;
          if(d < 8000) S.rtt = S.rtt ? Math.round(S.rtt * 0.6 + d * 0.4) : d;
          if(S.miss && d < BASE / 3) S.miss = 0;   /* رد سريع = الشبكة سليمة: المهلة ترجع لأصلها */
        }
      });
    }catch(e){ api.ok = false; return api; }
    api.probe = function(ms){
      try{
        if(is("isConnected")){
          if(S.pend && !pending()) S.pend = false;                               /* نبضة من اتصال سابق: ننساها */
          if(S.pend){ if(ms) arm(quick(ms)); }                                   /* فيه نبضة بالطريق: نقصّر انتظارها */
          else if(hold()){ S.fast = ms || 0; rt.sendHeartbeat(); }
          else S.fast = ms || 0;                                                  /* النبضة الدورية الجاية تاخذ المهلة القصيرة */
        }
        /* الاتصال مقطوع والمكتبة تنتظر دورها تحاول: نحاول الحين (بس لو فيه قنوات تبي الاتصال) */
        else if(typeof rt.connect === "function" && typeof rt.getChannels === "function" && rt.getChannels().length && !is("isConnecting") && !is("isDisconnecting")) rt.connect();
      }catch(e){}
    };
    try{
      window.addEventListener("online", function(){ api.probe(1200); });
      window.addEventListener("pageshow", function(e){ if(e && e.persisted) api.probe(1200); });
      /* ما نسمع لحدث navigator.connection «change»: المتصفح يرسله لما تتغير تقديراته لسرعة الشبكة (يعني بالضبط لما
         النت يبطأ)، ففحص سريع وقتها يقطع اتصال حي بس بطيء. انقطاع فعلي بدون حدث تمسكه النبضة الدورية خلال ثواني */
    }catch(e){}
    /* محاولة اتصال علقت (الشبكة موجودة بس ما يمر منها شي): المكتبة تنتظرها بدون حد، ولو رجع النت تبقى معلقة.
       لو المحاولة ما كملت خلال 7 ثواني نلغيها ونبدأ وحدة جديدة. وكل ما تكررت نصبر أكثر (10 ثم 14 ثانية) عشان شبكة
       بطيئة جدًا تاخذ وقتها، ونرجع لـ7 أول ما يتصل */
    var cAt = 0, cWait = 7000;
    setInterval(function(){
      try{
        if(!is("isConnecting")){ cAt = 0; if(is("isConnected")) cWait = 7000; return; }
        if(!cAt){ cAt = Date.now(); return; }
        if(Date.now() - cAt < cWait || typeof rt.disconnect !== "function" || typeof rt.connect !== "function" || typeof rt.getChannels !== "function") return;
        cAt = 0; cWait = cWait < 10000 ? 10000 : 14000;
        var again = function(){ try{ if(rt.getChannels().length && !is("isConnected") && !is("isConnecting")) rt.connect(); }catch(e){} };
        var off = rt.disconnect();
        if(off && off.then) off.then(again, again); else setTimeout(again, 0);
      }catch(e){}
    }, 2000);
    return api;
  };
})();
