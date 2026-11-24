#!/usr/bin/env node
/**
 * 一次性诊断：在微信开发者工具里复现「点上传截图 → 需要隐私授权」，
 * 抓出 requirePrivacyAuthorize / chooseImage 的**原始 errMsg**。
 *
 * 为什么需要：真机上只看到我们自己弹的「需要隐私授权」，
 * 看不出是「官方隐私弹窗没弹」还是「用户拒了」，也看不出 chooseImage 报什么。
 *
 * 用法：
 *   1) wx_auto(projectPath=apps/user/unpackage/dist/build/mp-weixin)
 *   2) cd tools/automator-tmp && npm i miniprogram-automator --no-save
 *   3) node ../../tools/scripts/probe-mp-privacy.cjs
 */
'use strict'

const path = require('path')
const automator = require(path.resolve(__dirname, '../automator-tmp/node_modules/miniprogram-automator'))

const WS = process.env.WS || 'ws://127.0.0.1:9420'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (...a) => console.log('[privacy]', ...a)

async function main() {
  const mp = await automator.connect({ wsEndpoint: WS })

  const events = []
  mp.on('console', (m) => events.push(m.type.toUpperCase() + ' ' + m.args.join(' ')))
  mp.on('exception', (e) => events.push('EXCEPTION ' + (e.message || JSON.stringify(e))))

  const page = await mp.reLaunch('/pages/rider/apply')
  await sleep(3000)
  const cur = await mp.currentPage()
  log('当前页 =', cur.path)
  const before = await page.data()
  log('初始 proofError =', JSON.stringify(before.proofError || ''))
  log('页面是否有截图框 =', (await page.$$('.shot-box')).length > 0)

  log('--- 点击截图框，看能不能走到 chooseImage ---')
  // 直接点页面上的截图区：uni-app 的方法不在 page 上按名字暴露，只能用元素点击触发
  const box = await page.$('.shot-box')
  const tap = box.tap().catch((e) => log('tap 报错：', (e && e.message) || e))
  const raced = await Promise.race([tap.then(() => 'done'), sleep(12000).then(() => 'timeout')])
  log('tap 结果 =', raced)

  await sleep(2000)
  const after = await page.data()
  log('之后 proofError =', JSON.stringify(after.proofError || ''))
  log('之后 proofPreview =', JSON.stringify((after.proofPreview || '').slice(0, 40)))
  log('之后 uploading =', after.uploading)

  log('--- console / 异常（重点看 [choose-image] 那几行）---')
  for (const e of events) log(e.slice(0, 300))

  await mp.disconnect()
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('[privacy] FATAL', e && (e.stack || e.message || e))
    process.exit(1)
  })
