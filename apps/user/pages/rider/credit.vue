<template>
	<view class="page">
		<view class="hero">
			<view class="hero-top">
				<text class="hero-title">我的信誉分</text>
				<text :class="['hero-level', 'level-' + levelKey]">{{ levelText }}</text>
			</view>
			<view class="hero-score-row">
				<text class="hero-score">{{ score }}</text>
				<text class="hero-unit">分</text>
			</view>
			<text class="hero-tip">按时送达、不随意放弃订单，信誉分就能保持在高位；后台调整也会记在这里。</text>
		</view>

		<view class="section-head">
			<text class="section-title">信誉记录</text>
			<text class="section-sub">共 {{ logs.length }} 条</text>
		</view>

		<view class="list" v-if="logs.length">
			<view v-for="log in logs" :key="log._id" class="log">
				<view class="log-top">
					<text class="log-type">{{ log.type_text || '信誉分调整' }}</text>
					<text :class="['log-delta', log.delta > 0 ? 'up' : 'down']">{{ log.delta_text }}</text>
				</view>

				<view class="log-order" v-if="log.task_title">
					<text class="log-order-label">订单</text>
					<text class="log-order-title">{{ log.task_title }}</text>
					<text class="log-order-id" v-if="log.task_id">{{ log.task_id }}</text>
				</view>

				<text class="log-reason">{{ log.reason || '未填写原因' }}</text>

				<view class="log-foot">
					<text class="log-time">{{ log.time_text }}</text>
					<text class="log-range">{{ log.before_score }} → {{ log.after_score }}</text>
				</view>
			</view>
		</view>

		<view class="empty" v-else>
			<text class="empty-title">还没有信誉分变动</text>
			<text class="empty-desc">完成订单不会扣分；放弃订单或后台调整时会在这里留一条记录。</text>
		</view>
	</view>
</template>

<script>
	export default {
		data() {
			return {
				score: 100,
				levelText: '优秀',
				levelKey: 'excellent',
				logs: []
			}
		},
		onLoad() {
			this.load()
		},
		onPullDownRefresh() {
			this.load().finally(() => uni.stopPullDownRefresh())
		},
		methods: {
			async load() {
				try {
					const data = await this.$store.dispatch('rider/fetchCreditLogs', 50)
					this.score = Number(data.credit_score)
					if (!Number.isFinite(this.score)) this.score = 100
					this.levelText = data.credit_level || '优秀'
					this.levelKey = this.levelKeyOf(this.score)
					this.logs = data.list || []
				} catch (e) {
					// 未登录/网络失败时保留空态，不弹窗打扰
					this.logs = []
				}
			},
			levelKeyOf(score) {
				if (score >= 90) return 'excellent'
				if (score >= 70) return 'good'
				if (score >= 50) return 'normal'
				return 'bad'
			}
		}
	}
</script>

<style lang="scss">
	.page {
		min-height: 100vh;
		background: #f2f3f5;
		padding: 24rpx 24rpx 80rpx;
	}

	.hero {
		background: linear-gradient(150deg, #1677ff 0%, #3f9bff 100%);
		border-radius: 20rpx;
		padding: 34rpx;
		color: #fff;
		margin-bottom: 24rpx;
	}

	.hero-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}

	.hero-title { font-size: 27rpx; opacity: 0.9; }
	.hero-level {
		font-size: 22rpx;
		padding: 4rpx 16rpx;
		border-radius: 20rpx;
		background: rgba(255, 255, 255, 0.22);
	}
	.level-excellent { background: rgba(18, 161, 80, 0.32); }
	.level-bad { background: rgba(212, 56, 13, 0.32); }

	.hero-score-row { display: flex; align-items: baseline; margin-top: 12rpx; }
	.hero-score { font-size: 90rpx; font-weight: 800; line-height: 1; }
	.hero-unit { margin-left: 10rpx; font-size: 28rpx; opacity: 0.85; }

	.hero-tip {
		display: block;
		margin-top: 18rpx;
		font-size: 22rpx;
		line-height: 1.6;
		opacity: 0.82;
	}

	.section-head {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		padding: 0 8rpx 14rpx;
	}
	.section-title { font-size: 29rpx; font-weight: 700; color: #1c1f24; }
	.section-sub { font-size: 22rpx; color: #9aa1ad; }

	.list { display: flex; flex-direction: column; gap: 16rpx; }

	.log {
		background: #fff;
		border-radius: 16rpx;
		padding: 24rpx 28rpx;
		display: flex;
		flex-direction: column;
		gap: 10rpx;
	}

	.log-top { display: flex; align-items: center; justify-content: space-between; }
	.log-type { font-size: 26rpx; font-weight: 600; color: #1c1f24; }
	.log-delta { font-size: 34rpx; font-weight: 800; }
	.log-delta.up { color: #12a150; }
	.log-delta.down { color: #d4380d; }

	.log-order {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 10rpx;
		background: #f6f8fa;
		border-radius: 10rpx;
		padding: 10rpx 14rpx;
	}
	.log-order-label {
		font-size: 20rpx;
		color: #7a818c;
		background: #e8ecf1;
		border-radius: 6rpx;
		padding: 2rpx 8rpx;
	}
	.log-order-title { font-size: 23rpx; color: #1c1f24; }
	.log-order-id { font-size: 20rpx; color: #a8abb2; }

	.log-reason { font-size: 23rpx; color: #5f6672; }
	.log-foot { display: flex; align-items: center; justify-content: space-between; }
	.log-time { font-size: 21rpx; color: #9aa1ad; }
	.log-range { font-size: 21rpx; color: #9aa1ad; }

	.empty {
		background: #fff;
		border-radius: 16rpx;
		padding: 70rpx 30rpx;
		display: flex;
		flex-direction: column;
		align-items: center;
	}
	.empty-title { font-size: 27rpx; font-weight: 600; color: #1c1f24; }
	.empty-desc { margin-top: 12rpx; font-size: 22rpx; color: #9aa1ad; text-align: center; line-height: 1.6; }
</style>
