import type { ComponentProps } from 'react';
import { motion } from 'motion/react';

/** motion 组件的过渡配置类型。 */
export type MotionTransition = NonNullable<ComponentProps<typeof motion.div>['transition']>;

/**
 * 统一的过渡入口：界面动效关闭时（低负载模式、减少动态效果，或跟随系统且系统要求减少）时长为 0，
 * 其余情况使用给定过渡。组件自己写了 transition 的地方都要经过这里，避免某一处漏掉减弱策略。
 */
export function motionTransition(motionDisabled: boolean, transition: MotionTransition): MotionTransition {
  return motionDisabled ? { duration: 0 } : transition;
}

/**
 * 统一的入场状态：界面动效关闭时组件直接以最终状态挂载，不播放入场动画，也不会出现停在初始状态的那一帧。
 */
export function motionInitial<T>(motionDisabled: boolean, initial: T): T | false {
  return motionDisabled ? false : initial;
}
