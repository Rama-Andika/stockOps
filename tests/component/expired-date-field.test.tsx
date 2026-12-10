// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ExpiredDateField } from '~/features/receiving/review/expired-date-field'

function renderField(overrides: Partial<Parameters<typeof ExpiredDateField>[0]> = {}) {
  const props = {
    id: 'ed-L1',
    itemName: 'MINYAK GORENG 2L',
    text: '',
    min: '2026-12-09',
    max: '2036-12-09',
    onTextChange: vi.fn(),
    onBlur: vi.fn(),
    onPick: vi.fn(),
    ...overrides,
  }
  const view = render(<ExpiredDateField {...props} />)
  return { props, ...view }
}

describe('ExpiredDateField', () => {
  it('menampilkan teks yang diberikan dan meneruskan ketikan apa adanya', () => {
    const { props } = renderField({ text: '15/08' })
    const input = screen.getByLabelText('Tanggal kedaluwarsa MINYAK GORENG 2L')
    expect(input).toHaveValue('15/08')

    fireEvent.change(input, { target: { value: '15/082' } })
    expect(props.onTextChange).toHaveBeenCalledWith('15/082')
  })

  it('Backspace sesudah garis miring melompatinya, supaya angka sebelumnya yang terhapus', () => {
    for (const [text, cursor, expected] of [
      ['12/12/2027', 3, 2],
      ['05//2027', 4, 2],
      ['12/12/2027', 2, 2],
    ] as const) {
      const { unmount } = renderField({ text })
      const input = screen.getByLabelText<HTMLInputElement>('Tanggal kedaluwarsa MINYAK GORENG 2L')
      input.setSelectionRange(cursor, cursor)
      fireEvent.keyDown(input, { key: 'Backspace' })
      expect(input.selectionStart).toBe(expected)
      unmount()
    }
  })

  it('memakai keypad angka dan bukan field scan', () => {
    renderField()
    const input = screen.getByLabelText('Tanggal kedaluwarsa MINYAK GORENG 2L')
    expect(input).toHaveAttribute('inputmode', 'numeric')
    expect(input).not.toBeDisabled()
    expect(input).not.toHaveAttribute('readonly')
  })

  it('melaporkan blur', () => {
    const { props } = renderField()
    fireEvent.blur(screen.getByLabelText('Tanggal kedaluwarsa MINYAK GORENG 2L'))
    expect(props.onBlur).toHaveBeenCalledTimes(1)
  })

  it('menampilkan galat dan menandai field tidak valid', () => {
    renderField({ error: 'Sudah lewat dari hari ini.' })
    const input = screen.getByLabelText('Tanggal kedaluwarsa MINYAK GORENG 2L')
    expect(screen.getByText('Sudah lewat dari hari ini.')).toBeInTheDocument()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', 'ed-L1-error')
  })

  it('tanpa galat tidak ada penanda tidak valid', () => {
    renderField()
    const input = screen.getByLabelText('Tanggal kedaluwarsa MINYAK GORENG 2L')
    expect(input).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/Sudah lewat/)).toBeNull()
  })

  it('tombol kalender tidak melempar galat walau showPicker tidak ada (jsdom)', () => {
    renderField()
    const button = screen.getByRole('button', {
      name: 'Pilih tanggal kedaluwarsa MINYAK GORENG 2L dari kalender',
    })
    expect(() => fireEvent.click(button)).not.toThrow()
  })

  it('tanggal dari kalender dilaporkan lewat onPick dan batasnya dipasang', () => {
    const { props, container } = renderField()
    const picker = container.querySelector('input[type="date"]') as HTMLInputElement
    expect(picker).toHaveAttribute('min', '2026-12-09')
    expect(picker).toHaveAttribute('max', '2036-12-09')

    fireEvent.change(picker, { target: { value: '2027-08-15' } })
    expect(props.onPick).toHaveBeenCalledWith('2027-08-15')
  })

  it('mengosongkan kalender (nilai kosong) tidak dilaporkan', () => {
    const { props, container } = renderField()
    const picker = container.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(picker, { target: { value: '' } })
    expect(props.onPick).not.toHaveBeenCalled()
  })
})
