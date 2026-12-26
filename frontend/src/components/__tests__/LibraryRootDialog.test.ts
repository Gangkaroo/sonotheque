import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'

import LibraryRootDialog from '@/components/LibraryRootDialog.vue'
import { i18n } from '@/plugins/i18n'
import { vuetify } from '@/plugins/vuetify'

it('re-enables dismissal and preserves the form when a save times out', async () => {
  const timeout = new AbortController()
  const timeoutSignal = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  })))

  const view = mount(LibraryRootDialog, {
    props: { modelValue: true },
    global: {
      plugins: [createPinia(), i18n, vuetify],
      stubs: {
        FolderBrowserDialog: true,
        VDialog: {
          props: ['persistent'],
          template: '<div :data-persistent="persistent"><slot /></div>',
        },
      },
    },
  })

  try {
    const button = (text: string) => view.findAll('button').find(btn => btn.text() === text)!
    const name = view.get<HTMLInputElement>('input')
    await name.setValue('Archive')
    expect(view.get('[data-persistent]').attributes('data-persistent')).toBe('false')
    await button('Add root').trigger('click')
    expect(timeoutSignal).toHaveBeenCalledWith(15_000)
    expect(button('Cancel').element.disabled).toBe(true)
    expect(view.get('[data-persistent]').attributes('data-persistent')).toBe('true')

    timeout.abort(new DOMException('Timed out', 'TimeoutError'))
    await flushPromises()
    expect(view.text()).toContain('Saving timed out.')
    expect(name.element.value).toBe('Archive')
    expect(button('Cancel').element.disabled).toBe(false)
    expect(view.get('[data-persistent]').attributes('data-persistent')).toBe('false')
    expect(view.emitted('saved')).toBeUndefined()
    await button('Cancel').trigger('click')
    expect(view.emitted('update:modelValue')).toEqual([[false]])
  } finally {
    view.unmount()
    timeoutSignal.mockRestore()
    vi.unstubAllGlobals()
  }
})
