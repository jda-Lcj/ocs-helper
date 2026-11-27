// ==UserScript==
// @name         课程自动下一集助手（通用版）
// @namespace    http://tampermonkey.net/
// @version      2.4
// @description  视频播完自动点“下一节”，并自动播放新视频；校验课程是否真的切换，防止跨专题时无效连点。Fork 自 E7G/ocs-helper (MIT)
// @author       E7G (原作者) / WorkBuddy (通用化改造)
// @match        *://*/*
// @grant        GM_setValue
// @grant        GM_getValue
// @updateURL    https://raw.githubusercontent.com/LCJ1108/ocs-helper/main/auto-study-helper.user.js
// @downloadURL  https://raw.githubusercontent.com/LCJ1108/ocs-helper/main/auto-study-helper.user.js
// ==/UserScript==

(function () {
    'use strict';

    /* ==================== 配置区：适配其他平台主要改这里 ==================== */
    const CONFIG = {
        checkInterval: 2000,          // 检测间隔（毫秒）
        videoStuckTime: 8000,         // 视频卡住多少毫秒后跳到结尾
        afterClickDelay: 8000,        // 点完“下一节”后等待加载的时间（跨专题加载慢，放宽到 8 秒）
        switchVerifyDelay: 12000,     // 点击后多长时间校验课程是否真的切换
        maxInvalidClicks: 2,          // 连续几次点击后课程没变就自动暂停（防止疯涨）
        maxConsecutiveNoButton: 6,    // 连续几次找不到按钮就判定为最后一节
        maxFrameDepth: 3,             // iframe 最大递归深度
        videoEndThreshold: 1.5,       // 距离结尾小于该秒数视为播完
        debug: true,                  // 是否在控制台输出日志

        // 出现这些文字，认为“本节课已学完”（优先级最高）
        completionKeywords: [
            '本章节学习完成', '学习完成', '恭喜你', '本节完成', '课程完成'
        ],

        // 这些文字的按钮会被当作“下一节”点击（按数组顺序匹配）
        nextKeywords: [
            '下一节', '下一课', '下一章', '下一个', '继续学习', '下一个视频', 'Next', 'next'
        ],

        // 以下为控制面板开关
        enableVideoStuckCheck: true,
        enableAutoNext: true,
        enableAutoPlay: true,        // 切到下一节后自动点播放
        isRunning: true
    };
    /* ==================================================================== */

    // ---------- 设置持久化 ----------
    function loadSettings() {
        try {
            const saved = GM_getValue('settings_v2');
            if (saved) return JSON.parse(saved);
        } catch (e) {
            console.log('[课程助手] 读取设置失败:', e);
        }
        return null;
    }

    function saveSettings() {
        try {
            GM_setValue('settings_v2', JSON.stringify({
                enableVideoStuckCheck: CONFIG.enableVideoStuckCheck,
                enableAutoNext: CONFIG.enableAutoNext,
                enableAutoPlay: CONFIG.enableAutoPlay,
                isRunning: CONFIG.isRunning
            }));
        } catch (e) {
            console.log('[课程助手] 保存设置失败:', e);
        }
    }

    const saved = loadSettings();
    if (saved) {
        if (typeof saved.enableVideoStuckCheck === 'boolean') CONFIG.enableVideoStuckCheck = saved.enableVideoStuckCheck;
        if (typeof saved.enableAutoNext === 'boolean') CONFIG.enableAutoNext = saved.enableAutoNext;
        if (typeof saved.enableAutoPlay === 'boolean') CONFIG.enableAutoPlay = saved.enableAutoPlay;
        if (typeof saved.isRunning === 'boolean') CONFIG.isRunning = saved.isRunning;
    }

    // ---------- 运行状态 ----------
    const state = {
        skipUntil: 0,
        noButtonCount: 0,
        isLastSection: false,
        lastVideo: null,
        lastNotice: null,
        lastNextBtn: null,
        clickedCount: 0,
        pendingClick: null,      // {time, fromLesson, clickText} 点击后待校验
        invalidClickCount: 0,    // 点击后课程未变化的连续次数
        pausedByInvalid: false,  // 因无效点击被自动暂停
        noticeText: '',
        buttonText: ''
    };

    function log(msg) {
        if (CONFIG.debug) console.log('[课程助手] ' + msg);
    }

    // ---------- 通用工具 ----------
    function isVisible(el, doc) {
        if (!el) return false;
        const win = doc.defaultView || window;
        let style;
        try { style = win.getComputedStyle(el); } catch (e) { return false; }
        if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    // 是否在视口内：目录里“已学完”的课程标记常带“学习完成”字样，
    // 若在屏幕外仍被当成弹窗，就会误判成“本节已完成”而反复点下一节。
    function isInViewport(el, doc) {
        try {
            const rect = el.getBoundingClientRect();
            const win = doc.defaultView || window;
            const h = win.innerHeight || 99999;
            const w = win.innerWidth || 99999;
            return rect.bottom > 0 && rect.top < h && rect.right > 0 && rect.left < w;
        } catch (e) {
            return true; // 判断不了就不拦，避免漏掉正常弹窗
        }
    }

    function safeClick(el) {
        if (!el) return false;
        try {
            if (typeof el.click === 'function') el.click();
            else el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            return true;
        } catch (e) {
            log('点击失败: ' + e.message);
            return false;
        }
    }

    // 取当前课程标识：优先 URL 里的 lesson_id，其次视频地址
    function getLessonId() {
        const href = location.href;
        const m = href.match(/lesson[_-]?id=([^&#]+)/i) ||
                  href.match(/chapter[_-]?id=([^&#]+)/i) ||
                  href.match(/video[_-]?id=([^&#]+)/i);
        if (m) return m[1];
        try {
            const v = state.lastVideo;
            if (v && (v.currentSrc || v.src)) return 'src:' + String(v.currentSrc || v.src).slice(-80);
        } catch (e) { }
        return 'href:' + href;
    }

    // 校验上一次点击“下一节”后课程是否真的切换了。
    // 跨专题时平台可能弹出“下一节”但目标课未加载，若不加校验就会每 4 秒重复无效点击。
    function verifyPendingClick() {
        const p = state.pendingClick;
        if (!p) return;
        const nowLesson = getLessonId();

        // 课程一旦变化，立即确认成功，让自动播放尽快接管
        if (nowLesson !== p.fromLesson) {
            log('确认课程已切换: ' + p.fromLesson + ' → ' + nowLesson);
            state.invalidClickCount = 0;
            state.pausedByInvalid = false;
            state.pendingClick = null;
            renderStatus();
            return;
        }

        // 课程没变且还没到校验时间，继续等
        if (Date.now() - p.time < CONFIG.switchVerifyDelay) return;

        // 超时仍没换课：判定为无效点击
        state.invalidClickCount++;
        log('点击“' + p.clickText + '”后课程未变化（' + nowLesson + '），无效点击 ' +
            state.invalidClickCount + '/' + CONFIG.maxInvalidClicks);
        state.pendingClick = null;
        if (state.invalidClickCount >= CONFIG.maxInvalidClicks) {
            state.pausedByInvalid = true;
            CONFIG.isRunning = false;
            saveSettings();
            log('连续无效点击，已自动暂停。可在面板点“重置”恢复，或检查平台是否需要手动播放。');
        }
        renderStatus();
    }

    // 在当前文档及其同源 iframe 中递归查找，返回第一个命中的结果
    function searchAllFrames(searchFn) {
        function walk(doc, depth, path) {
            try {
                const hit = searchFn(doc, path);
                if (hit) return hit;
            } catch (e) {
                log(path + ' 查找异常: ' + e.message);
            }
            if (depth >= CONFIG.maxFrameDepth) return null;

            let frames = [];
            try { frames = Array.from(doc.querySelectorAll('iframe, frame')); } catch (e) { }
            for (let i = 0; i < frames.length; i++) {
                let childDoc = null;
                try {
                    childDoc = frames[i].contentDocument ||
                        (frames[i].contentWindow && frames[i].contentWindow.document);
                } catch (e) {
                    log('跳过跨域 iframe ' + path + '/iframe[' + i + ']');
                    continue;
                }
                if (childDoc) {
                    const hit = walk(childDoc, depth + 1, path + '/iframe[' + i + ']');
                    if (hit) return hit;
                }
            }
            return null;
        }
        return walk(document, 0, '主页面');
    }

    // ---------- 元素查找 ----------
    function findVideo(doc, path) {
        const videos = Array.from(doc.querySelectorAll('video'));
        for (const v of videos) {
            if (isVisible(v, doc)) {
                log(path + ' 找到视频元素');
                return v;
            }
        }
        return null;
    }

    // 找“学习完成”提示：取文字最短的可见元素，尽量定位到弹窗本身而不是 body
    // 增加排除：script/style/输入框，以及带 contenteditable 的编辑区（防止把源码/文字当弹窗）
    function findCompletionNotice(doc, path) {
        const candidates = Array.from(
            doc.querySelectorAll('div, span, p, h1, h2, h3, h4, strong, section')
        );
        let best = null;
        let bestLen = Infinity;
        for (const el of candidates) {
            if (el.closest('script, style, textarea, pre, code, [contenteditable="true"]')) continue;
            const text = (el.innerText || el.textContent || '').trim();
            if (!text || text.length > 80) continue;
            if (!CONFIG.completionKeywords.some(k => text.includes(k))) continue;
            if (!isVisible(el, doc)) continue;
            if (!isInViewport(el, doc)) continue;
            if (text.length < bestLen) {
                best = el;
                bestLen = text.length;
            }
        }
        if (best) {
            state.noticeText = (best.innerText || best.textContent).trim();
            log(path + ' 找到完成提示: "' + state.noticeText + '"');
        }
        return best;
    }

    // 找“下一节”按钮：先在 button/a 中按精确文字匹配，再兜底到 div/span
    // 排除 script/style/源码区，避免把 GitHub 等代码页里的文字误当成按钮
    function findNextButton(doc, path) {
        function pick(selectorList, allowPlainDiv) {
            let best = null;
            let bestLen = Infinity;
            for (const el of Array.from(doc.querySelectorAll(selectorList))) {
                if (el.closest('script, style, textarea, pre, code, [contenteditable="true"]')) continue;
                const isControl = /^(BUTTON|A|INPUT)$/.test(el.tagName) ||
                    el.getAttribute('role') === 'button' || el.onclick || el.getAttribute('onclick');
                if (allowPlainDiv && !isControl) {
                    // 普通 div/span 兜底：要求鼠标样式是手型，或 class 里带 btn/button/next
                    let win = doc.defaultView || window;
                    let cursor = '';
                    try { cursor = win.getComputedStyle(el).cursor; } catch (e) { }
                    const cls = String(el.className || '');
                    if (cursor !== 'pointer' && !/btn|button|next|continue/i.test(cls)) continue;
                }
                const text = (el.innerText || el.textContent || el.value || '').trim();
                if (!text || text.length > 20) continue;
                if (!CONFIG.nextKeywords.some(k => text === k || text.includes(k))) continue;
                if (!isVisible(el, doc)) continue;
                if (text.length < bestLen) {
                    best = el;
                    bestLen = text.length;
                }
            }
            return best;
        }

        let btn = pick('button, a, [role="button"], input[type="button"], input[type="submit"]', false);
        if (!btn) btn = pick('div, span, li', true);
        if (btn) {
            state.buttonText = (btn.innerText || btn.textContent || btn.value || '').trim();
            log(path + ' 找到下一节按钮: "' + state.buttonText + '"');
        }
        return btn;
    }

    // ---------- 视频状态 ----------
    function isVideoCompleted(video) {
        if (!video) return false;
        try {
            if (video.ended) return true;
            if (video.duration > 0 && video.currentTime >= video.duration - CONFIG.videoEndThreshold) return true;
        } catch (e) { }
        return false;
    }

    function isVideoStuck(video) {
        if (!video || video.paused) return false;
        let duration = 0;
        try { duration = video.duration; } catch (e) { }
        if (!duration || !isFinite(duration)) return false;
        if (video.currentTime <= 0 || video.currentTime >= duration - CONFIG.videoEndThreshold) return false;

        const now = Date.now();
        if (video._wbLastTime === video.currentTime) {
            if (!video._wbStuckAt) {
                video._wbStuckAt = now;
                return false;
            }
            const stuck = now - video._wbStuckAt;
            log('视频疑似卡住 ' + stuck + 'ms');
            return stuck >= CONFIG.videoStuckTime;
        }
        video._wbLastTime = video.currentTime;
        video._wbStuckAt = null;
        return false;
    }

    function seekToEnd(video) {
        try {
            const d = video.duration;
            if (d > 0) {
                video.currentTime = d - CONFIG.videoEndThreshold;
                log('已跳到视频结尾附近');
            }
        } catch (e) {
            log('跳转结尾失败: ' + e.message);
        }
    }

    // 点击“封面 + 大播放按钮”型播放器上的播放按钮。
    // 这类平台切换课程后只显示封面图，video.play() 常常不生效，必须真的点按钮。
    function clickPlayerPlayButton(video) {
        try {
            const doc = video.ownerDocument;
            if (!doc) return false;
            const selectors = [
                '.vjs-big-play-button', '.vjs-play-control',
                '[class*="big-play"]', '[class*="play-btn"]',
                '[class*="playButton"]', '[class*="play-button"]',
                '[class*="player-play"]',
                'button[title*="播放"]', 'button[aria-label*="Play"]',
                'button[aria-label*="播放"]', '.play-btn', '.play-button'
            ];
            const vrect = video.getBoundingClientRect();
            for (const sel of selectors) {
                let els;
                try { els = doc.querySelectorAll(sel); } catch (e) { continue; }
                for (const el of els) {
                    if (!isVisible(el, doc)) continue;
                    const rect = el.getBoundingClientRect();
                    // 只点视频附近的按钮，避免误点页面上其它播放控件
                    const near = !(rect.right < vrect.left - 120 || rect.left > vrect.right + 120 ||
                                   rect.bottom < vrect.top - 120 || rect.top > vrect.bottom + 120);
                    if (!near) continue;
                    if (safeClick(el)) {
                        log('已点击播放器播放按钮: ' + sel);
                        return true;
                    }
                }
            }
        } catch (e) {
            log('点击播放器播放按钮异常: ' + e.message);
        }
        return false;
    }

    // 自动播放：先点播放器的播放按钮（封面型必需），再调 video.play()；被拦截则静音重试
    function ensurePlaying(video) {
        if (!video) return;
        let paused = false;
        try { paused = video.paused; } catch (e) { return; }
        if (!paused) return;                       // 已经在播，不动
        if (isVideoCompleted(video)) return;       // 已播完，不用播

        // 同一个视频 3 秒内只尝试一次，避免每轮都注册延时回调
        const now = Date.now();
        if (video._wbLastPlayAttempt && now - video._wbLastPlayAttempt < 3000) return;
        video._wbLastPlayAttempt = now;

        log('视频暂停，尝试自动播放');
        clickPlayerPlayButton(video);

        try {
            const p = video.play();
            if (p && typeof p.catch === 'function') {
                p.then(function () {
                    log('自动播放成功');
                }).catch(function (err) {
                    log('直接播放被拦截: ' + (err && err.name ? err.name : err));
                    // 兜底：静音后再播（浏览器允许静音自动播放）
                    try {
                        video.muted = true;
                        const p2 = video.play();
                        if (p2 && typeof p2.catch === 'function') {
                            p2.then(function () { log('静音自动播放成功'); })
                              .catch(function (e2) { log('静音播放也失败: ' + (e2 && e2.name ? e2.name : e2)); });
                        }
                    } catch (e2) {
                        log('静音播放异常: ' + e2.message);
                    }
                });
            }
        } catch (e) {
            log('调用 play() 异常: ' + e.message);
        }

        // 延时兜底：1.5 秒后仍暂停，再点一次播放按钮
        setTimeout(function () {
            let stillPaused = false;
            try { stillPaused = video.paused; } catch (e) { }
            if (stillPaused && !isVideoCompleted(video)) {
                log('播放未生效，再次尝试点击播放器播放按钮');
                clickPlayerPlayButton(video);
            }
        }, 1500);
    }

    // ---------- 控制面板 ----------
    function ensurePanel() {
        let panel = document.getElementById('wb-course-panel');
        if (panel) return panel;

        panel = document.createElement('div');
        panel.id = 'wb-course-panel';
        panel.style.cssText = [
            'position:fixed', 'bottom:12px', 'right:12px', 'width:250px',
            'background:rgba(24,26,32,0.88)', 'color:#fff', 'padding:10px',
            'border-radius:8px', 'font-size:12px', 'line-height:1.6',
            'z-index:2147483000', 'font-family:system-ui,sans-serif',
            'box-shadow:0 2px 10px rgba(0,0,0,0.3)'
        ].join(';');

        panel.innerHTML =
            '<div style="font-weight:bold;margin-bottom:4px">课程自动下一集 v2.4</div>' +
            '<div id="wb-status">状态: ' + (CONFIG.isRunning ? '运行中' : '已暂停') + '</div>' +
            '<div id="wb-found" style="color:#9fe0a0">视频:- 完成:- 按钮:-</div>' +
            '<div id="wb-diag" style="color:#a8c8e8;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">课:- 提示:- 按钮:-</div>' +
            '<div style="margin:4px 0">' +
            '<label><input type="checkbox" id="wb-stuck" ' + (CONFIG.enableVideoStuckCheck ? 'checked' : '') + '> 防卡住</label> ' +
            '<label><input type="checkbox" id="wb-next" ' + (CONFIG.enableAutoNext ? 'checked' : '') + '> 自动下一节</label>' +
            '</div>' +
            '<div style="margin:4px 0">' +
            '<label><input type="checkbox" id="wb-play" ' + (CONFIG.enableAutoPlay ? 'checked' : '') + '> 自动播放新视频</label>' +
            '</div>' +
            '<div style="display:flex;gap:5px;flex-wrap:wrap">' +
            '<button id="wb-toggle" style="flex:1;padding:6px 2px;border:0;border-radius:5px;cursor:pointer;font-weight:bold;color:#fff;background:#3b82f6">' + (CONFIG.isRunning ? '暂停' : '继续') + '</button>' +
            '<button id="wb-test" style="flex:1;padding:6px 2px;border:0;border-radius:5px;cursor:pointer;font-weight:bold;color:#fff;background:#10b981">立即检测</button>' +
            '</div>' +
            '<div style="display:flex;gap:5px;margin-top:5px">' +
            '<button id="wb-click" style="flex:1;padding:6px 2px;border:0;border-radius:5px;cursor:pointer;font-weight:bold;color:#1f2937;background:#fbbf24">手动下一节</button>' +
            '<button id="wb-reset" style="flex:1;padding:6px 2px;border:0;border-radius:5px;cursor:pointer;font-weight:bold;color:#fff;background:#ef4444">重置</button>' +
            '</div>';

        (document.body || document.documentElement).appendChild(panel);

        document.getElementById('wb-toggle').addEventListener('click', function () {
            CONFIG.isRunning = !CONFIG.isRunning;
            if (CONFIG.isRunning) {
                state.isLastSection = false;
                state.noButtonCount = 0;
                state.skipUntil = 0;
                state.pausedByInvalid = false;
                state.invalidClickCount = 0;
            }
            this.textContent = CONFIG.isRunning ? '暂停' : '继续';
            saveSettings();
            renderStatus();
            log('用户切换为' + (CONFIG.isRunning ? '运行' : '暂停'));
        });

        document.getElementById('wb-test').addEventListener('click', function () {
            log('=== 手动检测 ===');
            state.skipUntil = 0;
            mainCheck();
        });

        document.getElementById('wb-click').addEventListener('click', function () {
            const btn = searchAllFrames(findNextButton);
            if (btn) {
                safeClick(btn);
                state.skipUntil = Date.now() + CONFIG.afterClickDelay;
                log('手动点击了下一节');
            } else {
                log('没找到“下一节”按钮，可检查 CONFIG.nextKeywords');
                alert('没找到“下一节”按钮。请按 F12 打开控制台看日志，或把页面截图发给 WorkBuddy。');
            }
        });

        document.getElementById('wb-stuck').addEventListener('change', function () {
            CONFIG.enableVideoStuckCheck = this.checked;
            saveSettings();
            log('防卡住已' + (this.checked ? '开启' : '关闭'));
        });

        document.getElementById('wb-next').addEventListener('change', function () {
            CONFIG.enableAutoNext = this.checked;
            saveSettings();
            log('自动下一节已' + (this.checked ? '开启' : '关闭'));
        });

        document.getElementById('wb-play').addEventListener('change', function () {
            CONFIG.enableAutoPlay = this.checked;
            saveSettings();
            log('自动播放已' + (this.checked ? '开启' : '关闭'));
        });

        document.getElementById('wb-reset').addEventListener('click', function () {
            state.pendingClick = null;
            state.invalidClickCount = 0;
            state.pausedByInvalid = false;
            state.isLastSection = false;
            state.noButtonCount = 0;
            state.skipUntil = 0;
            CONFIG.isRunning = true;
            saveSettings();
            log('已重置，重新开始检测');
            renderStatus();
        });

        // 鼠标悬停时提亮，按下时轻微缩放，按钮反馈更明显
        ['wb-toggle', 'wb-test', 'wb-click', 'wb-reset'].forEach(function (id) {
            const b = document.getElementById(id);
            if (!b) return;
            b.addEventListener('mouseover', function () { this.style.filter = 'brightness(1.15)'; });
            b.addEventListener('mouseout', function () { this.style.filter = ''; });
            b.addEventListener('mousedown', function () { this.style.transform = 'scale(0.96)'; });
            b.addEventListener('mouseup', function () { this.style.transform = ''; });
        });

        return panel;
    }

    function renderStatus() {
        const statusEl = document.getElementById('wb-status');
        const foundEl = document.getElementById('wb-found');
        if (!statusEl || !foundEl) return;

        let status = CONFIG.isRunning ? '运行中' : '已暂停';
        if (state.isLastSection) status = '已暂停(最后一节)';
        if (state.pausedByInvalid) status = '已暂停(点击无效)';
        statusEl.textContent = '状态: ' + status + ' | 已点' + state.clickedCount + '次';
        foundEl.textContent =
            '视频:' + (state.lastVideo ? '有' : '-') +
            ' 完成:' + (state.lastNotice ? '有' : '-') +
            ' 按钮:' + (state.lastNextBtn ? '有' : '-');

        const diagEl = document.getElementById('wb-diag');
        if (diagEl) {
            const notice = state.noticeText ? state.noticeText.slice(0, 14) : '-';
            const btn = state.buttonText ? state.buttonText.slice(0, 10) : '-';
            diagEl.textContent = '课:' + getLessonId() + ' 提示:' + notice + ' 按钮:' + btn;
            diagEl.title = '课:' + getLessonId() + '\n提示:' + (state.noticeText || '-') +
                           '\n按钮:' + (state.buttonText || '-');
        }
        const toggleEl = document.getElementById('wb-toggle');
        if (toggleEl) toggleEl.textContent = CONFIG.isRunning ? '暂停' : '继续';
    }

    // ---------- 主循环 ----------
    function mainCheck() {
        // SPA 页面（#/路由）常会重建 DOM，把面板节点清掉；这里保证它一直在
        ensurePanel();

        // 先校验上一次点击是否真的换了课（即使脚本处于暂停也要校验）
        verifyPendingClick();

        if (!CONFIG.isRunning) {
            renderStatus();
            return;
        }

        const now = Date.now();
        const lesson = getLessonId();

        log('=== 开始检测 [课:' + lesson + '] ===');
        const video = searchAllFrames(findVideo);

        state.lastVideo = video;
        state.lastNotice = null;
        state.lastNextBtn = null;
        state.noticeText = '';
        state.buttonText = '';
        renderStatus();

        // 关键：没有可见 video 就完全不动作。
        // 这样在 GitHub 代码页等没有视频的页面，脚本不会误把源码里的“下一节”当按钮点击。
        if (!video) {
            log('页面没有可见视频元素，跳过（防止在无关页面误点）');
            return;
        }

        // 上一次点的“下一节”还没让课程切换时，不播放也不再点，等校验结果
        if (!state.pendingClick && CONFIG.enableAutoPlay) {
            ensurePlaying(video);
        }

        // 检测到下一节刚点过、页面还在加载时，后面的“判断完成”先跳过，避免误判
        if (now < state.skipUntil) {
            log('等待页面加载中...');
            return;
        }

        // 课程还没切换，绝不再次点击，避免原地疯涨计数
        if (state.pendingClick) {
            log('等待确认上一节点击是否生效，暂不重复点击');
            return;
        }

        // 防卡住
        if (CONFIG.enableVideoStuckCheck && !isVideoCompleted(video)) {
            if (isVideoStuck(video)) seekToEnd(video);
        }

        if (!CONFIG.enableAutoNext) {
            log('自动下一节已关闭');
            return;
        }

        const notice = searchAllFrames(findCompletionNotice);
        const nextBtn = searchAllFrames(findNextButton);
        state.lastNotice = notice;
        state.lastNextBtn = nextBtn;
        renderStatus();

        // 完成判定收紧：视频停在封面（暂停且在开头）时，即使页面残留“学习完成”
        // 字样也不算完成。跨专题切换时旧弹窗/目录完成标记常残留，这是疯涨的根因之一。
        let currentTime = 0;
        let pausedNow = true;
        try { currentTime = video.currentTime || 0; } catch (e) { }
        try { pausedNow = video.paused !== false; } catch (e) { }
        const atCover = pausedNow && currentTime < 3;
        const completed = (!!notice && !atCover) || isVideoCompleted(video);

        if (completed && nextBtn) {
            const fromLesson = getLessonId();       // 必须在点击前取，点击后 URL 可能立刻变
            const clickText = state.buttonText || '下一节';
            if (safeClick(nextBtn)) {
                state.pendingClick = { time: Date.now(), fromLesson: fromLesson, clickText: clickText };
                state.clickedCount++;
                state.noButtonCount = 0;
                state.skipUntil = Date.now() + CONFIG.afterClickDelay;
                log('已点击“' + clickText + '”，本轮共点击 ' + state.clickedCount + ' 次（待确认课程切换）');
            }
        } else if (completed && !nextBtn) {
            state.noButtonCount++;
            log('已完成但没找到下一节按钮 (' + state.noButtonCount + '/' + CONFIG.maxConsecutiveNoButton + ')');
            if (state.noButtonCount >= CONFIG.maxConsecutiveNoButton) {
                state.isLastSection = true;
                CONFIG.isRunning = false;
                saveSettings();
                log('疑似最后一节，已自动暂停');
                renderStatus();
            }
        } else {
            state.noButtonCount = 0;
            log('本节尚未播完，等待中 [课:' + lesson + ']');
        }
    }

    // ---------- 启动 ----------
    function init() {
        log('课程自动下一集助手 v2.4 已启动');
        log('匹配任意网站；完成关键词: ' + CONFIG.completionKeywords.join(' / '));
        log('下一节关键词: ' + CONFIG.nextKeywords.join(' / '));

        function start() {
            ensurePanel();
            renderStatus();
            // 只启动一个定时器，避免多次 boot 造成重复点击
            if (!window.wbCourseTimer) {
                if (CONFIG.isRunning) {
                    window.wbCourseTimer = setInterval(mainCheck, CONFIG.checkInterval);
                }
                // 兜底：即使暂时没视频，也每 2 秒检查一次面板是否被 SPA 清掉
                window.wbPanelGuard = setInterval(function () { ensurePanel(); }, CONFIG.checkInterval);
            }
        }

        // 不再依赖 load 事件（SPA 页面 load 触发早、DOM 还没渲染完）
        // 多点时间启动，且每次都只启动一个定时器
        setTimeout(start, 300);
        setTimeout(start, 1500);
        setTimeout(start, 4000);
        if (document.readyState === 'complete') setTimeout(start, 100);
        else window.addEventListener('DOMContentLoaded', function () { setTimeout(start, 100); });
    }

    init();
})();
