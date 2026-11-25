'use strict'
/**
 * 选图兜底（common/choose-image.js）的回归测试
 *
 * 守的是 2026-11-24 那个反馈：「骑手申请页，有的账号上传不了学籍截图」。
 * 根因不是上传接口，是选图这一步失败被静默吞掉了 ——
 * 微信的隐私授权 / 相册权限是按「用户 + 小程序」记的，被拒过的账号
 * chooseImage 直接 fail 且不再弹窗，而页面只有 success 回调，
 * 用户看到的就是「点了没反应」，其它账号一切正常。
 *
 * 所以这里把「失败也要有原因」这条钉死：每一类 errMsg 都要归类成
 * cancel / auth / privacy / fail，并且隐私授权没同意时不能直接拦下选图。
 *
 * 运行：node tests/choose-image.spec.js
 */

let passed = 0
const failures = []

function ok(cond, label, extra) {
  if (cond) {
    passed++
    console.log('  [OK] ' + label)
  } else {
    failures.push(label + (extra ? ' -> ' + JSON.stringify(extra) : ''))
    console.log('  [FAIL] ' + label + (extra ? ' -> ' + JSON.stringify(extra) : ''))
  }
}

function eq(actual, expect, label) {
  ok(actual === expect, label, { actual, expect })
}

/** 假的 uni：chooseImage 的行为由 nextPick 决定；showModal/openSetting 记进 calls */
function installFakeUni(nextPick) {
  const calls = []
  global.uni = {
    chooseImage(opts) {
      calls.push({ api: 'chooseImage', opts })
      setTimeout(() => nextPick(opts), 0)
    },
    showModal(opts) {
      calls.push({ api: 'showModal', opts })
      if (opts.success) opts.success({ confirm: true, cancel: false })
    },
    showToast(opts) {
      calls.push({ api: 'showToast', opts })
    },
    openSetting(opts) {
      calls.push({ api: 'openSetting' })
      if (opts && opts.success) opts.success({})
    }
  }
  return calls
}

function uninstall() {
  delete global.uni
  delete global.wx
}

async function main() {
  const M = await import('../apps/user/common/choose-image.js')

  console.log('\n[1] errMsg 归类')
  eq(M.classifyPickError('chooseImage:fail cancel'), 'cancel', '用户取消')
  eq(M.classifyPickError('chooseImage:fail auth deny'), 'auth', '权限被拒')
  eq(M.classifyPickError('chooseImage:fail system permission denied'), 'auth', '系统权限被拒')
  eq(
    M.classifyPickError('chooseImage:fail api scope is not declared in the privacy agreement'),
    'undeclared',
    '隐私协议里没声明相册 → 后台问题（不是用户没同意）'
  )
  eq(
    M.classifyPickError('chooseImage:fail privacy permission is not authorized'),
    'privacy',
    '用户还没同意隐私授权'
  )
  eq(M.classifyPickError('chooseImage:fail privacy interface is banned'), 'banned', '隐私接口被封禁')
  eq(M.classifyPickError('chooseImage:fail the permission value is offline'), 'auth', 'permission 关键字')
  eq(M.classifyPickError('chooseImage:fail unknown'), 'fail', '其它归到 fail')
  eq(M.classifyPickError(''), 'fail', '空 errMsg 不炸')
  eq(M.pickErrorText('cancel'), '', '取消不提示')
  ok(M.pickErrorText('auth').length > 0, '权限失败有文案')
  ok(M.pickErrorText('privacy').length > 0, '隐私失败有文案')
  ok(M.pickErrorText('undeclared').indexOf('管理员') >= 0, '未声明要指向管理员，而不是让用户去设置')
  ok(M.pickErrorText('banned').indexOf('管理员') >= 0, '封禁也要指向管理员')

  console.log('\n[2] 没有 wx（H5/App/老基础库）时隐私授权直接放行')
  uninstall()
  eq((await M.ensurePrivacy()).ok, true, '无 wx → 放行')
  global.wx = {}
  eq((await M.ensurePrivacy()).ok, true, '没有 getPrivacySetting → 放行')
  global.wx = { getPrivacySetting: () => {} }
  eq((await M.ensurePrivacy()).ok, true, '没有 requirePrivacyAuthorize → 放行')
  global.wx = {
    getPrivacySetting(opts) {
      opts.success({ needAuthorization: false })
    },
    requirePrivacyAuthorize() {
      throw new Error('不该调用')
    }
  }
  const done1 = await M.ensurePrivacy()
  eq(done1.ok, true, '已授权 → 放行且不再弹窗')
  eq(done1.need, false, '并记下「微信没要求授权」')

  console.log('\n[3] 需要授权时走 requirePrivacyAuthorize')
  let asked = 0
  global.wx = {
    getPrivacySetting(opts) {
      opts.success({ needAuthorization: true, privacyContractName: '隐私保护指引' })
    },
    requirePrivacyAuthorize(opts) {
      asked++
      opts.success()
    }
  }
  const done2 = await M.ensurePrivacy()
  eq(done2.ok, true, '用户同意 → ok')
  eq(done2.need, true, 'need 记下「微信要求过授权」')
  eq(asked, 1, '确实弹了一次授权')

  global.wx = {
    getPrivacySetting(opts) {
      opts.success({ needAuthorization: true })
    },
    requirePrivacyAuthorize(opts) {
      opts.fail({ errMsg: 'privacy deny' })
    }
  }
  eq((await M.ensurePrivacy()).ok, false, '用户拒绝 → ok=false')
  delete global.wx

  console.log('\n[4] 选图：成功路径')
  let calls = installFakeUni((opts) => opts.success({ tempFilePaths: ['wxfile://tmp_1.jpg'] }))
  let r = await M.chooseOneImage()
  eq(r.path, 'wxfile://tmp_1.jpg', '拿到图片路径')
  eq(r.reason, '', '成功时没有失败原因')
  eq(calls.filter((c) => c.api === 'chooseImage').length, 1, '只调了一次 chooseImage')
  const c0 = calls.find((c) => c.api === 'chooseImage')
  eq(c0.opts.count, 1, '只选一张')
  ok(c0.opts.sizeType.indexOf('compressed') >= 0, '要求微信压过的图（学籍截图本来就大）')

  console.log('\n[5] 选图：用户取消不打扰')
  uninstall()
  calls = installFakeUni((opts) => opts.fail({ errMsg: 'chooseImage:fail cancel' }))
  r = await M.chooseOneImage()
  eq(r.path, '', '没有路径')
  eq(r.reason, 'cancel', '识别为用户取消')
  eq(r.message, '', '取消不给文案（不弹提示）')
  eq(calls.filter((c) => c.api === 'showModal').length, 0, '取消不弹窗')

  console.log('\n[6] 选图：权限被拒要能说出原因')
  uninstall()
  calls = installFakeUni((opts) => opts.fail({ errMsg: 'chooseImage:fail auth deny' }))
  r = await M.chooseOneImage()
  eq(r.reason, 'auth', '识别为权限问题')
  ok(r.message.indexOf('相册权限') >= 0, '文案指向相册权限：' + r.message)
  eq(r.errMsg, 'chooseImage:fail auth deny', '原始 errMsg 带回来，方便真机排查')

  console.log('\n[7] 选图：隐私协议里没声明「选中的照片或视频信息」')
  uninstall()
  calls = installFakeUni((opts) =>
    opts.fail({ errMsg: 'chooseImage:fail api scope is not declared in the privacy agreement' })
  )
  r = await M.chooseOneImage()
  eq(r.reason, 'undeclared', '识别为「协议没声明」而不是「用户没同意」')
  ok(/管理员/.test(r.message), '文案指向管理员（客户端改不了）：' + r.message)

  console.log('\n[7b] 这种失败不能把人引到设置页（设置页里根本没这一项）')
  uninstall()
  calls = installFakeUni(() => {})
  M.handlePickFailure({ reason: 'undeclared', errMsg: 'chooseImage:fail api scope is not declared in the privacy agreement' })
  const m7 = calls.find((c) => c.api === 'showModal')
  ok(!!m7, '有说明弹窗')
  ok(m7.opts.content.indexOf('管理员') >= 0, '弹窗让找管理员')
  eq(calls.filter((c) => c.api === 'openSetting').length, 0, '不会去调 openSetting（那里没有相册开关）')

  console.log('\n[8] 隐私授权被拒 + 文案对不上的 fail，也要归到隐私')
  uninstall()
  global.wx = {
    getPrivacySetting(opts) {
      opts.success({ needAuthorization: true })
    },
    requirePrivacyAuthorize(opts) {
      opts.fail({ errMsg: 'privacy deny' })
    }
  }
  calls = installFakeUni((opts) => opts.fail({ errMsg: 'chooseImage:fail something new' }))
  r = await M.chooseOneImage()
  eq(r.reason, 'privacy', '归到隐私授权')
  // 关键：授权失败不能提前拦下选图，否则本来能用的账号反而选不了
  eq(calls.filter((c) => c.api === 'chooseImage').length, 1, '授权失败仍然尝试了 chooseImage')
  delete global.wx

  console.log('\n[9] 引导去设置')
  uninstall()
  calls = installFakeUni(() => {})
  M.guideImageAuth('auth')
  const modal = calls.find((c) => c.api === 'showModal')
  ok(!!modal, '弹了提示')
  ok(modal.opts.content.indexOf('照片') >= 0, '文案写清楚去哪儿开权限：' + modal.opts.content)
  eq(calls.filter((c) => c.api === 'openSetting').length, 1, '点「去设置」后调 openSetting')

  console.log('\n[10] 已同意过隐私授权，仍失败 → 一定要能区分出来（后台没声明）')
  uninstall()
  // 微信说「不需要授权」（用户早就同意过），但选图还是失败
  global.wx = {
    getPrivacySetting(opts) {
      opts.success({ needAuthorization: false })
    },
    requirePrivacyAuthorize() {
      throw new Error('不该调用')
    }
  }
  calls = installFakeUni((opts) =>
    opts.fail({ errMsg: 'chooseImage:fail api scope is not declared in the privacy agreement' })
  )
  r = await M.chooseOneImage()
  eq(r.privacy.need, false, '把「微信没要求授权」如实带出来')
  eq(r.privacy.ok, true, '授权这一步是通过的')
  eq(r.reason, 'undeclared', '所以失败原因不能写成「没同意」')
  ok(/管理员/.test(r.message), '要指向后台补声明：' + r.message)
  delete global.wx

  uninstall()

  console.log('\n-----------------------------')
  console.log('passed ' + passed + ', failed ' + failures.length)
  if (failures.length) {
    failures.forEach((f) => console.log('  FAILED: ' + f))
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
