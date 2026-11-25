/**
 * 选图（相册 / 拍照）兜底
 *
 * 背景（2026-11-24 骑手申请页反馈「有的账号传不了学籍截图」）：
 * 微信的**隐私授权**（隐私保护指引）和相册/相机权限，都是微信按「用户 + 小程序」
 * 记住的。某个账号从没同意过、或者以前点过「拒绝」，微信就不会再弹窗，直接让
 * chooseImage 走 fail。原来的调用只写了 success 回调，fail 是空的 ——
 * 用户看到的就是「点了上传截图，一点反应都没有」，而已经同意过的账号一切正常，
 * 于是表现为「有的账号传不上去」。
 *
 * 这里把「先补授权 → 再选图 → 失败给人话」收敛成一条路：
 *   1. 选图前用 wx.getPrivacySetting / wx.requirePrivacyAuthorize 把隐私授权补齐
 *      （老基础库没有这两个接口，直接放行，行为与以前一致）；
 *   2. fail 时按 errMsg 分类：用户取消 / 没权限 / 隐私协议没声明 / 其它，
 *      分别给出能照做的提示，并允许「去设置」或「改用相机」；
 *   3. 选到的图片路径统一返回 { path, reason, message }，调用方不用再猜。
 *
 * 注意：所有 wx.* 调用都做了存在性判断，非微信端（H5/App）自动退回 uni 原生能力。
 */

/** 微信侧的对象；非微信端为 null */
function wxF() {
	return typeof wx !== 'undefined' ? wx : null
}

/**
 * 补隐私授权（尽力而为）。
 *
 * 返回 { ok, need }：
 *   ok   —— true = 已同意 / 不需要授权；false = 用户拒绝或接口报错。
 *   need —— 微信报的「是否需要用户授权」（getPrivacySetting 原值）。
 *           need=false 却仍然失败，说明不是「没同意」，而是后台隐私协议没声明这条权限
 *           —— 现场排查最需要分清的就是这两种情况。
 * 调用方拿到 ok=false 也**不要**直接拦下选图：只把它当成「失败原因可能是这个」，
 * 真正的判断交给 chooseImage 自己的结果，避免兜底反而挡住原本能用的账号。
 * 没有 getPrivacySetting 的基础库说明还没启用隐私校验，直接放行。
 */
export function ensurePrivacy() {
	return new Promise((resolve) => {
		let settled = false
		const finish = (ok, need) => {
			if (settled) return
			settled = true
			resolve({ ok, need })
		}
		const w = wxF()
		if (!w || typeof w.getPrivacySetting !== 'function') return finish(true, false)
		// 只有 getPrivacySetting 没有 requirePrivacyAuthorize 的版本（2.32.3 以前），
		// 说明还不会强制隐私校验，放行即可。
		if (typeof w.requirePrivacyAuthorize !== 'function') return finish(true, false)

		w.getPrivacySetting({
			success: (res) => {
				const need = Boolean(res && res.needAuthorization)
				if (!need) return finish(true, false)
				w.requirePrivacyAuthorize({
					success: () => finish(true, true),
					fail: () => finish(false, true)
				})
			},
			// 查不到就别拦着：宁可按以前的行为走，也不能因为兜底反而选不了图
			fail: () => finish(true, false)
		})
	})
}

/**
 * 把 chooseImage 的 errMsg 归类。
 * 微信不同版本 / iOS 安卓的文案不完全一样，所以用关键字兜。
 *
 * 这几种必须分开，因为「解法」完全不同（2026-11-24 真机反馈踩到的坑）：
 *   undeclared —— 后台隐私保护指引里没声明「选中的照片或视频信息」，
 *                 微信在弹窗之前就直接拒了；客户端无解，只能让管理员去后台补。
 *                 之前把它当成「用户没同意」，于是把人引到设置页，而设置页里根本没有这一项。
 *   banned     —— 微信把该小程序的隐私接口封禁了（action_code=2）。
 *   privacy    —— 用户确实还没同意（或把官方弹窗关掉了），重试会再弹。
 *   auth       —— 系统相册/相机权限被拒，要去手机设置里开。
 */
export function classifyPickError(errMsg) {
	const m = String(errMsg || '')
	if (/cancel/i.test(m)) return 'cancel'
	if (/scope is not declared|api scope/i.test(m)) return 'undeclared'
	if (/banned/i.test(m)) return 'banned'
	if (/privacy/i.test(m)) return 'privacy'
	if (/auth|permission|deny|denied|authorize|forbid/i.test(m)) return 'auth'
	return 'fail'
}

/** 每一类失败给一句用户能照做的话；取消不提示 */
export function pickErrorText(reason) {
	if (reason === 'cancel') return ''
	if (reason === 'undeclared') return '小程序隐私协议里还没声明「选择照片」，需要管理员在微信后台补'
	if (reason === 'banned') return '微信暂时限制了本小程序的隐私接口，请联系管理员'
	if (reason === 'privacy') return '还没同意隐私授权，点「重新选择」会再弹一次授权'
	if (reason === 'auth') return '微信没拿到相册权限，请允许访问照片后重试'
	return '选图失败，请再试一次'
}

/**
 * 选一张图。
 *
 * opts.sourceType：默认 ['album', 'camera']；想强制拍照就传 ['camera']。
 * 返回：
 *   { path, reason: '', message: '' }        成功
 *   { path: '', reason, message, errMsg }    失败（reason 见 classifyPickError）
 *
 * 不抛异常：选图失败只是这一步没做成，页面照常可用，不要因此把整页搞崩。
 *
 * 注意顺序：先**尽力**补隐私授权，但不管补没补上都要继续调 chooseImage ——
 * 用户拒绝授权时 chooseImage 自己会失败，我们只是把原因说得更准；
 * 反过来，如果这里因为接口异常就提前拦下，反而会让本来能选图的账号选不了图。
 */
export async function chooseOneImage(opts = {}) {
	const privacy = await ensurePrivacy()
	const privacyOk = privacy.ok

	return new Promise((resolve) => {
		uni.chooseImage({
			count: 1,
			sizeType: ['compressed'],
			sourceType: opts.sourceType || ['album', 'camera'],
			success: (res) => {
				const path = res && res.tempFilePaths && res.tempFilePaths[0]
				if (!path) {
					return resolve({ path: '', reason: 'fail', message: '没有取到图片，请重试', errMsg: '', privacy })
				}
				resolve({ path, reason: '', message: '', errMsg: '', privacy })
			},
			fail: (e) => {
				const errMsg = (e && e.errMsg) || ''
				let reason = classifyPickError(errMsg)
				// 没同意的账号，微信不同版本的报错文案五花八门，统一归到「隐私授权」这条
				if (!privacyOk && reason === 'fail') reason = 'privacy'
				// 原始 errMsg 留在控制台：真机调试时能直接看到是隐私、权限还是别的
				if (reason !== 'cancel') {
					console.warn('[choose-image] 选图失败：', reason, errMsg, 'needAuth=' + (privacy.need ? 1 : 0))
				}
				resolve({ path: '', reason, message: pickErrorText(reason), errMsg, privacy })
			}
		})
	})
}

/**
 * 选图失败后的引导。按原因给不同的下一步：
 *   auth               → 手机设置里开相册权限（openSetting 能到哪算哪）
 *   privacy            → 用户没同意，点「重新选择」会再弹一次官方授权弹窗
 *   undeclared/banned  → 后台/平台侧的问题，客户端做不了任何事，别让人白折腾
 */
export function guideImageAuth(reason) {
	if (reason === 'privacy') {
		uni.showModal({
			title: '需要隐私授权',
			content: '微信要求先同意《隐私保护指引》才能读取你选择的照片。点「重新选择」会再弹一次授权；一直不弹的话，退出小程序重进再试。',
			showCancel: false,
			confirmText: '知道了'
		})
		return
	}

	if (reason === 'undeclared' || reason === 'banned') {
		uni.showModal({
			title: '需要管理员处理',
			content:
				'这不是你手机的问题：小程序的隐私协议里还没声明「选择照片」，或微信暂时限制了该接口。把下面的错误信息发给管理员，后台补齐后就能用。',
			showCancel: false,
			confirmText: '知道了'
		})
		return
	}

	// 其它原因没有特定解法，交给调用方用 toast 带出去，这里不弹窗
	if (reason !== 'auth') return

	uni.showModal({
		title: '需要相册权限',
		content: '请在「手机设置 → 微信 → 照片」里允许微信访问照片，然后再回来上传；也可以直接用相机现场拍一张。',
		confirmText: '去设置',
		cancelText: '知道了',
		confirmColor: '#007AFF',
		success: (r) => {
			if (!r.confirm) return
			uni.openSetting({ fail: () => {} })
		}
	})
}

/**
 * 选图失败的统一处理（三个页面共用，免得每个页面各写一套 if）。
 * 取消不打扰；其它原因弹一次说明。
 */
export function handlePickFailure(picked) {
	const reason = picked && picked.reason
	if (!reason || reason === 'cancel') return
	guideImageAuth(reason)
}
