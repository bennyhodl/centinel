import { cn } from "cn"

/**
 * A slot whose data has not arrived. With `mask`, it is a bar as long as that text would
 * run and as tall as its letters, set inside the real element: the line keeps its font
 * and its height, so nothing moves when the data lands. A mask is one line; text that will
 * wrap takes a bar a line. Without, a block sized by its classes. Only data slots get one;
 * the chrome around them renders for real.
 */
function Skeleton({ className, mask, ...props }: React.ComponentProps<"span"> & { mask?: string }) {
  return (
    <span
      data-slot="skeleton"
      aria-hidden
      className={cn(
        "skeleton",
        mask === undefined ? "block rounded-md" : "inline-block h-[0.72em] max-w-full overflow-hidden rounded-full align-middle whitespace-nowrap text-transparent select-none",
        className,
      )}
      {...props}
    >
      {mask}
    </span>
  )
}

export { Skeleton }
