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
 * 返回 true = 已同意 / 不需要授权；false = 用户拒绝或接口报错。
 * 调用方拿到 false 也**不要**直接拦下选图：只把它当成「失败原因可能是这个」，
 * 真正的判断交给 chooseImage 自己的结果，避免兜底反而挡住原本能用的账号。
 * 没有 getPrivacySetting 的基础库说明还没启用隐私校验，直接放行。
 */
export function ensurePrivacy() {
	return new Promise((resolve) => {
		let settled = false
		const finish = (ok) => {
			if (settled) return
			settled = true
			resolve(ok)
		}
		const w = wxF()
		if (!w || typeof w.getPrivacySetting !== 'function') return finish(true)
		// 只有 getPrivacySetting 没有 requirePrivacyAuthorize 的版本（2.32.3 以前），
		// 说明还不会强制隐私校验，放行即可。
		if (typeof w.requirePrivacyAuthorize !== 'function') return finish(true)

		w.getPrivacySetting({
			success: (res) => {
				if (!res || !res.needAuthorization) return finish(true)
				w.requirePrivacyAuthorize({
					success: () => finish(true),
					fail: () => finish(false)
				})
			},
			// 查不到就别拦着：宁可按以前的行为走，也不能因为兜底反而选不了图
			fail: () => finish(true)
		})
	})
}

/**
 * 把 chooseImage 的 errMsg 归类。
 * 微信不同版本 / iOS 安卓的文案不完全一样，所以用关键字兜。
 */
export function classifyPickError(errMsg) {
	const m = String(errMsg || '')
	if (/cancel/i.test(m)) return 'cancel'
	// 后台隐私保护指引里没声明「选中的照片或视频信息」时是这句
	if (/privacy|scope is not declared|api scope/i.test(m)) return 'privacy'
	if (/auth|permission|deny|denied|authorize|forbid/i.test(m)) return 'auth'
	return 'fail'
}

/** 每一类失败给一句用户能照做的话；取消不提示 */
export function pickErrorText(reason) {
	if (reason === 'cancel') return ''
	if (reason === 'privacy') return '还没同意隐私授权，暂时不能选图'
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
	const privacyOk = await ensurePrivacy()

	return new Promise((resolve) => {
		uni.chooseImage({
			count: 1,
			sizeType: ['compressed'],
			sourceType: opts.sourceType || ['album', 'camera'],
			success: (res) => {
				const path = res && res.tempFilePaths && res.tempFilePaths[0]
				if (!path) {
					return resolve({ path: '', reason: 'fail', message: '没有取到图片，请重试', errMsg: '' })
				}
				resolve({ path, reason: '', message: '', errMsg: '' })
			},
			fail: (e) => {
				const errMsg = (e && e.errMsg) || ''
				let reason = classifyPickError(errMsg)
				// 没同意的账号，微信不同版本的报错文案五花八门，统一归到「隐私授权」这条
				if (!privacyOk && reason === 'fail') reason = 'privacy'
				// 原始 errMsg 留在控制台：真机调试时能直接看到是隐私、权限还是别的
				if (reason !== 'cancel') console.warn('[choose-image] 选图失败：', reason, errMsg)
				resolve({ path: '', reason, message: pickErrorText(reason), errMsg })
			}
		})
	})
}

/**
 * 相册/相机被拒绝后的引导。
 *
 * 这里能做的只有两件事：把手机里的开关位置说清楚，并尝试拉开小程序的设置页。
 * 相册权限在系统层面，openSetting 不一定列得出来，所以文案必须自己写全。
 */
export function guideImageAuth(reason) {
	const content =
		reason === 'privacy'
			? '微信需要你先同意《隐私保护指引》才能读取你选择的照片。点「重试」会再弹一次授权；如果一直不弹，请退出小程序重进，或联系管理员。'
			: '请在「手机设置 → 微信 → 照片」里允许微信访问照片，然后再回来上传；也可以直接用相机现场拍一张。'
	uni.showModal({
		title: reason === 'privacy' ? '需要隐私授权' : '需要相册权限',
		content,
		confirmText: '去设置',
		cancelText: '知道了',
		confirmColor: '#007AFF',
		success: (r) => {
			if (!r.confirm) return
			uni.openSetting({ fail: () => {} })
		}
	})
}
