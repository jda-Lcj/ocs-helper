// ==UserScript==
// @name         课程自动下一集助手（通用版）
// @namespace    http://tampermonkey.net/
// @version      2.2
// @description  视频播完自动点“下一节”，并自动播放新视频；支持任意课程平台（含 iframe）。Fork 自 E7G/ocs-helper (MIT)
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
        afterClickDelay: 4000,        // 点完“下一节”后等待加载的时间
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
        clickedCount: 0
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
            if (text.length < bestLen) {
                best = el;
                bestLen = text.length;
            }
        }
        if (best) log(path + ' 找到完成提示: "' + (best.innerText || best.textContent).trim() + '"');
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
        if (btn) log(path + ' 找到下一节按钮: "' + (btn.innerText || btn.textContent || btn.value || '').trim() + '"');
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

    // 自动播放：切到下一节后视频常处于暂停态，尝试播放；被浏览器拦截则先静音再试
    function ensurePlaying(video) {
        if (!video) return;
        let paused = false;
        try { paused = video.paused; } catch (e) { return; }
        if (!paused) return;                       // 已经在播，不动
        if (isVideoCompleted(video)) return;       // 已播完，不用播

        // 避免和“手动点下一节”后的加载等待冲突，但等待期结束后由主循环持续尝试
        log('视频处于暂停态，尝试自动播放');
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
    }

    // ---------- 控制面板 ----------
    function ensurePanel() {
        let panel = document.getElementById('wb-course-panel');
        if (panel) return panel;

        panel = document.createElement('div');
        panel.id = 'wb-course-panel';
        panel.style.cssText = [
            'position:fixed', 'bottom:12px', 'right:12px', 'width:210px',
            'background:rgba(24,26,32,0.88)', 'color:#fff', 'padding:10px',
            'border-radius:8px', 'font-size:12px', 'line-height:1.6',
            'z-index:2147483000', 'font-family:system-ui,sans-serif',
            'box-shadow:0 2px 10px rgba(0,0,0,0.3)'
        ].join(';');

        panel.innerHTML =
            '<div style="font-weight:bold;margin-bottom:4px">课程自动下一集</div>' +
            '<div id="wb-status">状态: ' + (CONFIG.isRunning ? '运行中' : '已暂停') + '</div>' +
            '<div id="wb-found" style="color:#9fe0a0">视频:- 完成提示:- 按钮:-</div>' +
            '<div style="margin:4px 0">' +
            '<label><input type="checkbox" id="wb-stuck" ' + (CONFIG.enableVideoStuckCheck ? 'checked' : '') + '> 防卡住</label> ' +
            '<label><input type="checkbox" id="wb-next" ' + (CONFIG.enableAutoNext ? 'checked' : '') + '> 自动下一节</label>' +
            '</div>' +
            '<div style="margin:4px 0">' +
            '<label><input type="checkbox" id="wb-play" ' + (CONFIG.enableAutoPlay ? 'checked' : '') + '> 自动播放新视频</label>' +
            '</div>' +
            '<div style="display:flex;gap:4px;flex-wrap:wrap">' +
            '<button id="wb-toggle" style="flex:1">' + (CONFIG.isRunning ? '暂停' : '继续') + '</button>' +
            '<button id="wb-test" style="flex:1">立即检测</button>' +
            '</div>' +
            '<div style="display:flex;gap:4px;margin-top:4px">' +
            '<button id="wb-click" style="flex:1">手动下一节</button>' +
            '</div>';

        (document.body || document.documentElement).appendChild(panel);

        document.getElementById('wb-toggle').addEventListener('click', function () {
            CONFIG.isRunning = !CONFIG.isRunning;
            if (CONFIG.isRunning) {
                state.isLastSection = false;
                state.noButtonCount = 0;
                state.skipUntil = 0;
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

        return panel;
    }

    function renderStatus() {
        const statusEl = document.getElementById('wb-status');
        const foundEl = document.getElementById('wb-found');
        if (!statusEl || !foundEl) return;

        let status = CONFIG.isRunning ? '运行中' : '已暂停';
        if (state.isLastSection) status = '已暂停(疑似最后一节)';
        statusEl.textContent = '状态: ' + status + ' | 已点' + state.clickedCount + '次';
        foundEl.textContent =
            '视频:' + (state.lastVideo ? '有' : '-') +
            ' 完成:' + (state.lastNotice ? '有' : '-') +
            ' 按钮:' + (state.lastNextBtn ? '有' : '-');
    }

    // ---------- 主循环 ----------
    function mainCheck() {
        // SPA 页面（#/路由）常会重建 DOM，把面板节点清掉；这里保证它一直在
        ensurePanel();

        if (!CONFIG.isRunning) {
            renderStatus();
            return;
        }

        const now = Date.now();

        log('=== 开始检测 ===');
        const video = searchAllFrames(findVideo);

        state.lastVideo = video;
        state.lastNotice = null;
        state.lastNextBtn = null;
        renderStatus();

        // 关键：没有可见 video 就完全不动作。
        // 这样在 GitHub 代码页等没有视频的页面，脚本不会误把源码里的“下一节”当按钮点击。
        if (!video) {
            log('页面没有可见视频元素，跳过（防止在无关页面误点）');
            return;
        }

        // 自动播放：切到下一节后若视频是暂停的，尝试播放（放在等待期之前，尽早触发）
        if (CONFIG.enableAutoPlay) {
            ensurePlaying(video);
        }

        // 检测到下一节刚点过、页面还在加载时，后面的“判断完成”先跳过，避免误判
        if (now < state.skipUntil) {
            log('等待页面加载中...');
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

        // “完成提示”出现，或视频已播完，就算本节课结束
        const completed = !!notice || isVideoCompleted(video);

        if (completed && nextBtn) {
            if (safeClick(nextBtn)) {
                state.clickedCount++;
                state.noButtonCount = 0;
                state.skipUntil = Date.now() + CONFIG.afterClickDelay;
                log('已点击“下一节”，本轮共点击 ' + state.clickedCount + ' 次');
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
            log('本节尚未播完，等待中');
        }
    }

    // ---------- 启动 ----------
    function init() {
        log('课程自动下一集助手 v2.2 已启动');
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
