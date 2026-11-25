<template>
	<view class="chat-page">
		<!-- 顶部信息条：对方 + 这单的标题/状态；点一下可以回订单 -->
		<view class="chat-head" @click="goTask">
			<view class="head-avatar" :style="{ background: peerColor }">
				<image v-if="peerAvatar" class="head-avatar-img" :src="peerAvatar" mode="aspectFill"></image>
				<text v-else class="head-avatar-text">{{ initial(peer.nickname) }}</text>
			</view>
			<view class="head-main">
				<view class="head-row">
					<text class="head-name">{{ peer.nickname || '对方' }}</text>
					<text class="head-status">{{ task.status_text || '' }}</text>
				</view>
				<text class="head-task">{{ task.title || '订单沟通' }}</text>
			</view>
			<text class="head-arrow">›</text>
		</view>

		<view class="load-err" v-if="loadErr">
			<text class="load-err-title">会话打不开</text>
			<text class="load-err-msg">{{ loadErr }}</text>
			<view class="load-err-btn" @click="retry">重新加载</view>
		</view>

		<scroll-view class="chat-body" scroll-y :scroll-into-view="anchor" :scroll-with-animation="true"
			:show-scrollbar="false">
			<view class="notice">
				<text>只在平台内沟通和付款，私下转账不受保护。</text>
			</view>

			<view class="msg-list">
				<block v-for="(m, i) in messages" :key="m._id">
					<!-- 合并会话里换个订单了：加一条分隔，避免误以为还是同一单 -->
					<view v-if="orderSep(i)" class="order-sep">
						<text>{{ m.task_title }}</text>
					</view>
					<view v-if="showTime(i)" class="time-sep">{{ fmtTime(m.create_time) }}</view>

					<!-- 系统提示 -->
					<view v-if="m.type === 'system'" class="sys-msg">
						<text>{{ m.content }}</text>
					</view>

					<!-- 普通消息 -->
					<view v-else class="msg" :class="{ mine: m.from_id === me }">
						<view class="avatar" :style="{ background: m.from_id === me ? myColor : peerColor }">
							<image v-if="m.from_id === me ? myAvatar : peerAvatar" class="avatar-img"
								:src="m.from_id === me ? myAvatar : peerAvatar" mode="aspectFill"></image>
							<text v-else>{{ m.from_id === me ? initial(myName) : initial(peer.nickname) }}</text>
						</view>
						<view class="bubble-wrap">
							<view v-if="m.type === 'image'" class="bubble-img-wrap">
								<image class="bubble-img" :src="bubbleSrc(m)" mode="widthFix" @click="openPreview(m)"></image>
								<text v-if="!bubbleSrc(m)" class="bubble-img-tip">{{ m._imgFailed ? '图片加载失败，点开重试' : '图片加载中…' }}</text>
							</view>
							<view v-else class="bubble">{{ m.content }}</view>
							<text class="send-state" v-if="m.pending">发送中…</text>
							<text class="send-state err" v-else-if="m.failed" @click="resend(m)">发送失败，点此重发</text>
						</view>
					</view>
				</block>
			</view>

			<view id="chat-bottom" class="bottom-anchor"></view>
		</scroll-view>

		<view class="input-bar">
			<scroll-view class="quick-row" scroll-x :show-scrollbar="false" v-if="!draft">
				<text class="quick" v-for="q in quickReplies" :key="q" @click="useQuick(q)">{{ q }}</text>
			</scroll-view>
			<view class="input-row">
				<view class="img-btn" @click="pickImage">＋</view>
				<view class="input-box">
					<textarea class="input" v-model="draft" :style="{ height: inputHeight }" :maxlength="300"
						:show-confirm-bar="false" confirm-type="send" :cursor-spacing="24" placeholder="说点什么…"
						@confirm="send" @input="onDraftInput"></textarea>
				</view>
				<view class="send-btn" :class="{ disabled: !canSend }" @click="send">发送</view>
			</view>
		</view>
	</view>
</template>

<script>
	/**
	 * 订单内聊天
	 *
	 * 只有「这单的发布者」和「这单的骑手」能进来 —— 服务端 assertChatMember 会再校验一次。
	 * 没有 websocket，用 4 秒轮询增量拉消息（after=最后一条时间），够两个人聊了。
	 */
	const QUICK = ['我快到了', '放门口就行', '在楼下等你', '稍等一下']

	import { uploadImage, thumbDataUri, resolveImageSrc, prefetchImages } from '@/common/image.js'
	import { chooseOneImage, handlePickFailure } from '@/common/choose-image.js'
	import { handleAuthError } from '@/common/session.js'

	function pad(n) {
		return n < 10 ? '0' + n : '' + n
	}

	/** 只有这几种 src 能直接画出来：内嵌 data URI、本地临时文件、http(s) 链接、本地静态资源 */
	function displayable(src) {
		const s = String(src || '')
		if (!s) return false
		if (s.indexOf('data:image/') === 0) return true
		if (s.indexOf('wxfile://') === 0) return true
		if (s.indexOf('http://') === 0 || s.indexOf('https://') === 0) return true
		if (s.charAt(0) === '/') return true
		return false
	}

	export default {
		data() {
			return {
				taskId: '',
				peerId: '',
				role: 'user',
				me: '',
				peer: {},
				task: {},
				messages: [],
				draft: '',
				sending: false,
				loading: false,
				loadErr: '',
				taskCount: 0,
				anchor: '',
				timer: null,
				imgMap: {},
				multi: 1,
				quickReplies: QUICK
			}
		},
		computed: {
			/**
			 * 输入框高度自己算，不用 textarea 的 auto-height。
			 * 微信原生 textarea 的 auto-height 会忽略 CSS 高度、按默认 150px 渲染，
			 * 这就是「框比按钮高一截」的根因；改成固定行高 × 行数后高度完全可控。
			 */
			inputHeight() {
				return 44 * this.multi + 'rpx'
			},
			canSend() {
				return !!this.draft.trim() && !this.sending
			},
			myName() {
				const u = uni.getStorageSync('userInfo') || {}
				return u.nickname || '我'
			},
			myAvatar() {
				const u = uni.getStorageSync('userInfo') || {}
				return displayable(u.avatar) ? u.avatar : ''
			},
			peerAvatar() {
				return displayable(this.peer.avatar) ? this.peer.avatar : ''
			},
			peerColor() {
				return this.colorOf(this.peer.nickname)
			},
			myColor() {
				return this.colorOf(this.myName)
			}
		},		onLoad(query) {
			this.taskId = (query && query.taskId) || ''
			// 合并会话模式：传 peer，按「人」拉全部订单的消息
			this.peerId = (query && query.peer) || ''
			this.role = query && query.role === 'rider' ? 'rider' : 'user'
			if (!this.taskId && !this.peerId) {
				uni.showToast({ title: '缺少会话参数', icon: 'none' })
				setTimeout(() => uni.navigateBack(), 800)
				return
			}
			this.load()
		},
		onShow() {
			if ((this.taskId || this.peerId) && this.me) {
				this.load()
				this.startPolling()
			}
		},
		onHide() {
			this.stopPolling()
		},
		onUnload() {
			this.stopPolling()
		},
		methods: {
			api() {
				return uniCloud.importObject(this.role === 'rider' ? 'xyyx-rider' : 'xyyx-user', { customUI: true })
			},
			meta() {
				return {
					nonce: 'c_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10),
					timestamp: Date.now()
				}
			},
			async load() {
				if (this.loading) return
				this.loading = true
				this.loadErr = ''
				try {
					let d = null
					if (this.peerId) {
						try {
							const res = await this.api().getChatThread(this.peerId)
							if (res.code !== 0) { handleAuthError(res); throw new Error(res.msg || '合并会话加载失败') }
							d = res.data || {}
						} catch (e) {
							// 合并会话出错就退回「按订单」：聊天能不能用比合并更重要
							if (!this.taskId) throw e
							console.warn('[chat] 合并会话失败，降级为按订单：', (e && e.message) || e)
							this.peerId = ''
							const res2 = await this.api().getChat(this.taskId)
							if (res2.code !== 0) throw new Error(res2.msg || '加载失败')
							d = res2.data || {}
						}
					} else {
						const res = await this.api().getChat(this.taskId)
						if (res.code !== 0) { handleAuthError(res); throw new Error(res.msg || '加载失败') }
						d = res.data || {}
					}
					this.me = d.me || ''
					this.peer = d.peer || {}
					this.task = d.task || {}
					this.messages = d.list || []
					this.taskCount = (d.tasks && d.tasks.length) || 0
					this.resolveImages()
					this.syncTitle()
					this.scrollToBottom()
					this.startPolling()
				} catch (e) {
					// 原来这里只弹一个 toast，一闪而过就成了「点了没反应 / 页面打不开」。
					// 改成页面上留一张错误卡片 + 重试按钮，用户能看到原因，也我们能据此定位。
					this.loadErr = (e && e.message) || '加载失败'
					console.warn('[chat] 会话加载失败：', this.loadErr)
				} finally {
					this.loading = false
				}
			},
			retry() {
				this.load()
			},
			/** 合并会话里「换单」的那一条要不要加订单分隔 */
			orderSep(i) {
				if (!this.peerId || this.taskCount < 2) return false
				const cur = this.messages[i]
				if (!cur || !cur.task_title) return false
				if (i === 0) return true
				return this.messages[i - 1].task_id !== cur.task_id
			},
			async poll() {
				// 会话一开始是空的时候也要轮询：对方可能先发消息
				if (this.loading || this.sending) return
				const last = this.messages.length ? this.messages[this.messages.length - 1].create_time : 0
				try {
					const res = this.peerId
						? await this.api().getChatThread(this.peerId, { after: last })
						: await this.api().getChat(this.taskId, { after: last })
					if (res.code !== 0) return
					const list = (res.data && res.data.list) || []
					if (!list.length) return
					const exists = new Set(this.messages.map((m) => m._id))
					const add = list.filter((m) => !exists.has(m._id))
					if (!add.length) return
					this.messages = this.messages.concat(add)
					this.resolveImages()
					this.scrollToBottom()
				} catch (e) {
					// 轮询失败不打扰用户
				}
			},
			startPolling() {
				if (this.timer) return
				this.timer = setInterval(() => this.poll(), 4000)
			},
			stopPolling() {
				if (this.timer) {
					clearInterval(this.timer)
					this.timer = null
				}
			},
			syncTitle() {
				if (this.peer && this.peer.nickname) {
					uni.setNavigationBarTitle({ title: this.peer.nickname })
				}
			},
			scrollToBottom() {
				this.anchor = ''
				this.$nextTick(() => {
					this.anchor = 'chat-bottom'
				})
			},
			imgUrl(fileID) {
				return this.imgMap[fileID] || fileID
			},
			/**
			 * 气泡里图片的 src：
			 * 1. 新消息自带缩略图 data URI（不依赖域名、不会过期）；
			 * 2. 老消息只有 cloud:// fileID，用临时链接兜底；
			 * 3. 都没有就留空（显示灰底，不出现裂图图标）。
			 */
			bubbleSrc(m) {
				if (!m || m.type !== 'image') return ''
				if (displayable(m.thumb)) return m.thumb
				if (displayable(m.content)) return m.content
				const url = this.imgMap[m.content]
				return displayable(url) ? url : ''
			},
			/** 把聊天里没有缩略图的老图片补上：直读 data URI 优先，失败再落盘、最后临时链接 */
			async resolveImages() {
				const ids = Array.from(new Set(this.messages
					.filter((m) => m.type === 'image' && typeof m.content === 'string' && m.content.indexOf('cloud://') === 0)
					.map((m) => m.content)
					.filter((id) => !displayable(this.imgMap[id]))))
				// 一次最多补 4 张，并行取（串行时 4 张就是 4 个来回）
				const todo = ids.slice(0, 4)
				const map = await prefetchImages(this.role, todo, { concurrency: 2 })
				for (const id of todo) {
					const src = map[id]
					if (src) {
						this.imgMap = Object.assign({}, this.imgMap, { [id]: src })
						this.messages.forEach((m) => {
							if (m.type === 'image' && m.content === id) {
								m._imgFailed = false
								m._imgErr = ''
							}
						})
					} else {
						// 标记失败，气泡上给「点开重试」；单张失败不影响其它消息
						this.messages.forEach((m) => {
							if (m.type === 'image' && m.content === id) {
								m._imgFailed = true
								m._imgErr = '图片读取失败'
							}
						})
					}
				}
			},
			useQuick(q) {
				this.draft = q
				this.multi = 1
			},
			/** 输入时按内容算行数（最多 3 行），高度随行数变，不再靠原生 auto-height */
			onDraftInput(e) {
				const val = (e && e.detail && e.detail.value) != null ? String(e.detail.value) : this.draft
				const lines = Math.max(1, val.split('\n').length, Math.ceil(val.length / 18))
				this.multi = Math.min(3, lines)
			},
			send() {
				this.pushAndSend(this.draft.trim(), 'text')
			},
			async pickImage() {
				if (this.sending) return
				// 以前只写了 success 回调：相册/隐私授权被拒过的账号会静默失败，
				// 点了「发图片」毫无反应。现在失败的每一类都给一句能照做的话。
				const picked = await chooseOneImage()
				if (!picked.path) {
					if (picked.reason === 'cancel') return
					handlePickFailure(picked)
					if (picked.reason === 'fail') uni.showToast({ title: picked.message, icon: 'none' })
					return
				}
				const path = picked.path
				uni.showLoading({ title: '上传中…', mask: true })
				try {
					// 先做一张内嵌缩略图：上屏/对方展示都不依赖云存储域名
					const thumb = await thumbDataUri(path, { width: 480, maxLen: 12000 })
					// 原图传得更清楚一点（1280 宽），点开预览时用
					const fileID = await uploadImage(path, { role: this.role, dir: 'chat', width: 1280, quality: 65 })
					uni.hideLoading()
					this.pushAndSend(fileID, 'image', thumb)
				} catch (e) {
					uni.hideLoading()
					uni.showToast({ title: (e && e.message) || '图片发送失败', icon: 'none' })
				}
			},
			async pushAndSend(content, type, thumb) {
				if (!content || this.sending) return
				this.sending = true
				if (type === 'text') {
					this.draft = ''
					this.multi = 1
				}
				const tempId = 'tmp_' + Date.now()
				const now = Date.now()
				// 先上屏，弱网下也有反馈
				this.messages.push({
					_id: tempId,
					from_id: this.me,
					content,
					type,
					thumb: thumb || '',
					create_time: now,
					pending: true
				})
				this.scrollToBottom()
				try {
					// 合并会话（按人）走 sendChatThread，单订单会话仍走 sendChat；
					// 合并那条路出错时自动退回按订单发送，保证「消息一定发得出去」。
					const sendOnce = async () => {
						const r = this.peerId
							? await this.api().sendChatThread(this.peerId, content, this.meta(), type, thumb || '')
							: await this.api().sendChat(this.taskId, content, this.meta(), type, thumb || '')
						if (!r || r.code !== 0) throw new Error((r && r.msg) || '发送失败')
						return r
					}
					let res
					try {
						res = await sendOnce()
					} catch (e) {
						if (this.peerId && this.taskId) {
							console.warn('[chat] 合并会话发送失败，降级为按订单：', (e && e.message) || e)
							this.peerId = ''
							res = await sendOnce()
						} else {
							throw e
						}
					}
					const saved = res.data || {}
					const i = this.messages.findIndex((m) => m._id === tempId)
					if (i >= 0) {
						this.messages.splice(i, 1, {
							_id: saved._id || tempId,
							from_id: this.me,
							content,
							type,
							thumb: saved.thumb || thumb || '',
							create_time: saved.create_time || now
						})
					}
					// 只有没有缩略图的老式消息才需要临时链接兜底
					if (type === 'image' && !thumb) this.resolveImages()
				} catch (e) {
					const m = this.messages.find((x) => x._id === tempId)
					if (m) {
						m.pending = false
						m.failed = true
					}
					uni.showToast({ title: (e && e.message) || '发送失败', icon: 'none' })
				} finally {
					this.sending = false
					this.scrollToBottom()
				}
			},
			resend(m) {
				this.messages = this.messages.filter((x) => x._id !== m._id)
				this.pushAndSend(m.content, m.type || 'text', m.thumb || '')
			},
			/**
			 * 点开看大图：交给自建的预览页（swiper + image）。
			 * uni.previewImage 对本地文件/data URI 会一直转圈，这里不再用它。
			 * 预览页先显示缩略图（秒开），再在后台取原图替换。
			 */
			openPreview(m) {
				if (!m || m.type !== 'image') return
				const list = []
				let current = 0
				this.messages.forEach((msg) => {
					if (msg.type !== 'image') return
					const src = this.bubbleSrc(msg) || (displayable(msg.thumb) ? msg.thumb : '')
					if (!src) return
					if (msg === m) current = list.length
					const content = typeof msg.content === 'string' ? msg.content : ''
					const isRef = /^cloud:\/\//.test(content) || /^https?:\/\//.test(content)
					list.push({ src, fileID: isRef ? content : '' })
				})
				if (!list.length) {
					uni.showToast({ title: '这张图暂时打不开', icon: 'none' })
					return
				}
				uni.setStorageSync('__imagePreview', { list: list.slice(0, 40), current, role: this.role })
				uni.navigateTo({ url: '/pages/common/image-preview' })
			},
			showTime(i) {
				if (i === 0) return true
				return this.messages[i].create_time - this.messages[i - 1].create_time > 5 * 60 * 1000
			},
			fmtTime(ts) {
				const n = Number(ts) || 0
				if (!n) return ''
				const d = new Date(n)
				const now = new Date()
				const hm = pad(d.getHours()) + ':' + pad(d.getMinutes())
				const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
				if (n >= start) return hm
				if (n >= start - 86400000) return '昨天 ' + hm
				if (d.getFullYear() === now.getFullYear()) return d.getMonth() + 1 + '月' + d.getDate() + '日 ' + hm
				return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
			},
			initial(name) {
				const s = String(name || '?').trim()
				return s ? s.slice(0, 1) : '?'
			},
			colorOf(name) {
				const colors = ['#5b8def', '#f2994a', '#27ae60', '#9b51e0', '#eb5757', '#2d9cdb']
				let sum = 0
				const s = String(name || '')
				for (let i = 0; i < s.length; i++) sum += s.charCodeAt(i)
				return colors[sum % colors.length]
			},
			goTask() {
				// 合并会话里没有「这一单」，用最后一单的 id 兜底；取不到就不跳
				const id = this.taskId || (this.task && this.task._id) || ''
				if (!id) return
				if (this.role === 'rider') {
					uni.navigateTo({ url: '/pages/rider/detail?id=' + id })
				} else {
					uni.setStorageSync('currentViewTaskId', id)
					uni.navigateTo({ url: '/pages/xyyx/requirement-detail-info/requirement-detail-info?type=completed' })
				}
			}
		}
	}
</script>

<style lang="scss">
	.chat-page {
		display: flex;
		flex-direction: column;
		height: 100vh;
		background: #f2f3f5;
	}

	.chat-head {
		flex-shrink: 0;
		display: flex;
		align-items: center;
		padding: 18rpx 24rpx;
		background: #fff;
		border-bottom: 1rpx solid #eef0f3;
	}

	.head-avatar {
		width: 76rpx;
		height: 76rpx;
		border-radius: 50%;
		overflow: hidden;
		display: flex;
		align-items: center;
		justify-content: center;
		flex-shrink: 0;
	}

	.head-avatar-img { width: 100%; height: 100%; }
	.head-avatar-text { color: #fff; font-size: 30rpx; font-weight: 600; }

	.head-main {
		flex: 1;
		min-width: 0;
		margin-left: 18rpx;
	}

	.head-row { display: flex; align-items: center; }

	.head-name {
		font-size: 30rpx;
		font-weight: 600;
		color: #1c1f24;
		max-width: 300rpx;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}

	.head-status {
		margin-left: 12rpx;
		font-size: 20rpx;
		color: #1677ff;
		background: rgba(22, 119, 255, 0.08);
		padding: 3rpx 12rpx;
		border-radius: 8rpx;
	}

	.head-task {
		display: block;
		margin-top: 6rpx;
		font-size: 22rpx;
		color: #9aa1ad;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}

	.head-arrow { font-size: 34rpx; color: #c7cbd3; margin-left: 8rpx; }

	.chat-body {
		flex: 1;
		height: 0;
	}

	.notice {
		margin: 18rpx 24rpx 0;
		padding: 12rpx 18rpx;
		background: #fff8e8;
		border-radius: 10rpx;
		font-size: 21rpx;
		color: #9a6200;
		text-align: center;
	}

	.msg-list { padding: 20rpx 24rpx 10rpx; }

	/* 合并会话里换订单了：一条淡色标题，别让它看起来像同一条时间线上的话 */
	.order-sep {
		margin: 18rpx 0 6rpx;
		text-align: center;

		text {
			display: inline-block;
			max-width: 80%;
			padding: 6rpx 18rpx;
			background: #eceff4;
			border-radius: 999rpx;
			font-size: 21rpx;
			color: #7d8592;
		}
	}

	/* 加载失败不再是「一闪而过的 toast」，页面上留一张卡片，能看清原因也能重试 */
	.load-err {
		flex-shrink: 0;
		margin: 18rpx 24rpx 0;
		padding: 24rpx;
		background: #fff1f0;
		border-radius: 14rpx;
		border: 1rpx solid #ffd6d3;
	}

	.load-err-title {
		display: block;
		font-size: 27rpx;
		font-weight: 600;
		color: #c0392b;
	}

	.load-err-msg {
		display: block;
		margin-top: 8rpx;
		font-size: 23rpx;
		color: #a4544c;
		line-height: 1.5;
		word-break: break-all;
	}

	.load-err-btn {
		margin-top: 16rpx;
		align-self: flex-start;
		display: inline-block;
		padding: 10rpx 28rpx;
		background: #fff;
		border: 1rpx solid #ffc9c4;
		border-radius: 999rpx;
		font-size: 23rpx;
		color: #c0392b;
		text-align: center;
	}

	.time-sep {
		text-align: center;
		font-size: 21rpx;
		color: #a7adb8;
		margin: 18rpx 0 14rpx;
	}

	.sys-msg {
		text-align: center;
		margin: 10rpx 0;
	}

	.sys-msg text {
		display: inline-block;
		max-width: 80%;
		font-size: 21rpx;
		color: #8b93a1;
		background: rgba(139, 147, 161, 0.10);
		padding: 8rpx 18rpx;
		border-radius: 8rpx;
	}

	.msg {
		display: flex;
		align-items: flex-start;
		margin-bottom: 20rpx;

		&.mine {
			flex-direction: row-reverse;

			.bubble-wrap { align-items: flex-end; }

			.bubble {
				background: #1677ff;
				color: #fff;
				border-radius: 16rpx 4rpx 16rpx 16rpx;
			}
		}
	}

	.avatar {
		width: 72rpx;
		height: 72rpx;
		border-radius: 50%;
		overflow: hidden;
		display: flex;
		align-items: center;
		justify-content: center;
		color: #fff;
		font-size: 28rpx;
		font-weight: 600;
		flex-shrink: 0;
	}

	.avatar-img { width: 100%; height: 100%; }

	.bubble-wrap {
		display: flex;
		flex-direction: column;
		max-width: 68%;
		margin: 0 16rpx;
	}

	.bubble {
		padding: 18rpx 22rpx;
		background: #fff;
		color: #1c1f24;
		font-size: 28rpx;
		line-height: 1.55;
		border-radius: 4rpx 16rpx 16rpx 16rpx;
		word-break: break-all;
	}

	.bubble-img {
		width: 360rpx;
		max-height: 480rpx;
		border-radius: 12rpx;
		background: #e9edf3;
	}

	.bubble-img-wrap {
		position: relative;
		display: inline-block;
		min-width: 200rpx;
		min-height: 200rpx;
		border-radius: 12rpx;
		background: #e9edf3;
	}

	.bubble-img-tip {
		position: absolute;
		left: 0;
		right: 0;
		top: 50%;
		transform: translateY(-50%);
		text-align: center;
		font-size: 22rpx;
		color: #9aa1ad;
	}

	.send-state {
		margin-top: 6rpx;
		font-size: 19rpx;
		color: #a7adb8;
	}

	.send-state.err { color: #eb5757; }

	.bottom-anchor { height: 20rpx; }

	.input-bar {
		flex-shrink: 0;
		background: #fff;
		border-top: 1rpx solid #eef0f3;
		padding: 12rpx 20rpx calc(12rpx + env(safe-area-inset-bottom));
	}

	.quick-row {
		white-space: nowrap;
		margin-bottom: 12rpx;
		width: 100%;
	}

	.quick {
		display: inline-block;
		margin-right: 12rpx;
		padding: 8rpx 18rpx;
		border-radius: 20rpx;
		background: #f2f3f5;
		color: #5c6370;
		font-size: 22rpx;
	}

	.input-row {
		display: flex;
		align-items: flex-end;
	}

	.img-btn {
		width: 84rpx;
		height: 84rpx;
		line-height: 84rpx;
		text-align: center;
		font-size: 40rpx;
		color: #5c6370;
		background: #f2f3f5;
		border-radius: 16rpx;
		margin-right: 12rpx;
		flex-shrink: 0;
	}

	/**
	 * 输入框外层用普通 view 控制高度。
	 * 微信 textarea 是原生组件：直接给它 height/flex 时高度经常不生效，还会盖住上方的快捷短语；
	 * 套一层 view 后，外层 84rpx 和「＋」「发送」对齐，里面 textarea 自己按内容长高。
	 */
	.input-box {
		flex: 1;
		min-height: 84rpx;
		background: #f2f3f5;
		border-radius: 16rpx;
		padding: 20rpx 22rpx;
		box-sizing: border-box;
		display: flex;
		align-items: center;
	}

	.input {
		flex: 1;
		width: 100%;
		height: 44rpx;
		min-height: 44rpx;
		max-height: 220rpx;
		background: transparent;
		padding: 0;
		font-size: 28rpx;
		line-height: 44rpx;
		box-sizing: border-box;
	}

	.send-btn {
		margin-left: 14rpx;
		width: 128rpx;
		height: 84rpx;
		line-height: 84rpx;
		text-align: center;
		border-radius: 16rpx;
		background: #1677ff;
		color: #fff;
		font-size: 27rpx;
		font-weight: 600;

		&.disabled {
			background: #d6e4ff;
			color: #fff;
		}
	}
</style>
