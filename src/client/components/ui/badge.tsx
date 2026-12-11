import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium tracking-tight transition-colors',
  {
    variants: {
      variant: {
        default: 'bg-zinc-800/80 text-zinc-200 border-zinc-700/80',
        synced: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
        cadAhead: 'bg-amber-500/15 text-amber-400 border-amber-500/30',
        meshOnly: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
        empty: 'bg-zinc-800/50 text-zinc-400 border-zinc-700/60',
        destructive: 'bg-red-500/15 text-red-400 border-red-500/30',
        outline: 'bg-transparent text-zinc-300 border-zinc-700/80',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps): React.JSX.Element {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { badgeVariants };
