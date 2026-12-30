import {retryWrite} from '../orders/checkout';
import {activate,assertClose,closed,money,stayTransaction} from './stay';
import { PrismaService } from '../prisma/prisma.service';
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { RoomBooking } from '@prisma/client';
import { IRoomService } from '../rooms/room.interface';
import { IMealPlanService } from '../meal-plans/meal-plan.interface';
import { CreateRoomBookingDto, UpdateRoomBookingDto } from './room-booking.dto';
import { IRoomBookingRepository, IRoomBookingService } from './room-booking.interface';

@Injectable()
export class RoomBookingService implements IRoomBookingService {
  private readonly logger = new Logger(RoomBookingService.name);

  constructor(
    private db: PrismaService,
    @Inject('IRoomBookingRepository')
    private roomBookingRepository: IRoomBookingRepository,
    @Inject('IRoomService')
    private roomService: IRoomService,
    @Inject('IMealPlanService')
    private mealPlanService: IMealPlanService,
  ) {}

  /**
   * Calculate meal subtotal based on pricing type.
   */
  private calculateMealSubtotal(
    price: number,
    pricingType: string,
    guestCount: number,
    nights: number,
  ): number {
    switch (pricingType) {
      case 'per_booking':
        return price;
      case 'per_night':
        return price * nights;
      case 'per_guest':
        return price * guestCount;
      case 'per_guest_per_night':
        return price * guestCount * nights;
      default:
        return price * guestCount * nights;
    }
  }

  async create(createRoomBookingDto: CreateRoomBookingDto, createdBy?: string): Promise<RoomBooking> {
    try {
      // Check if the room exists and is available
      const room = await this.roomService.findOne(createRoomBookingDto.roomId);
      if (!room) {
        throw new NotFoundException(`Room with ID ${createRoomBookingDto.roomId} not found`);
      }
      if (room.status !== 'available') {
        throw new ConflictException(`Room is currently "${room.status}" and cannot be booked`);
      }

      // Validate dates
      const checkIn = new Date(createRoomBookingDto.checkInDate);
      const checkOut = new Date(createRoomBookingDto.checkOutDate);

      if (checkOut <= checkIn) {
        throw new BadRequestException('Check-out date must be after check-in date');
      }

      const effectiveRoomPrice = createRoomBookingDto.roomPrice ?? room.initialPrice;
      if (effectiveRoomPrice == null || Number.isNaN(Number(effectiveRoomPrice))) {
        throw new BadRequestException('Provide roomPrice or set initialPrice on the room.');
      }

      // Calculate room subtotal
      const roomSubtotal = effectiveRoomPrice * createRoomBookingDto.numberOfNights;
      const guestCount = createRoomBookingDto.guestCount || 1;
      const mealGuestCount = createRoomBookingDto.mealGuestCount || 0;

      // Build meal snapshot data
      let mealPlanId: string | undefined;
      let mealPlanName: string | undefined;
      let mealPlanType: string | undefined;
      let mealPricingType: string | undefined;
      let mealPrice = 0;
      let mealSubtotal = 0;
      let mealItems: any = null;

      if (createRoomBookingDto.mealPlanId) {
        const mealPlan = await this.mealPlanService.findOne(createRoomBookingDto.mealPlanId);

        if (!mealPlan.isActive) {
          throw new BadRequestException('Selected meal plan is not active');
        }

        mealPlanId = mealPlan.id;
        mealPlanName = mealPlan.name;
        mealPlanType = mealPlan.type;
        mealPricingType = mealPlan.pricingType;
        mealPrice = mealPlan.price;
        mealItems = mealPlan.items
          .filter((item) => item.isActive)
          .map((item) => ({ name: item.name, description: item.description }));

        const effectiveMealGuestCount = mealGuestCount > 0 ? mealGuestCount : guestCount;
        mealSubtotal = this.calculateMealSubtotal(
          mealPlan.price,
          mealPlan.pricingType,
          effectiveMealGuestCount,
          createRoomBookingDto.numberOfNights,
        );
      }

      // Calculate totals
      const subtotal = money(roomSubtotal + mealSubtotal);
      const discount = createRoomBookingDto.discount || 0;
      const total = money(subtotal - discount);
      const paid = createRoomBookingDto.paid || 0;
      const balance = money(total - paid);

      const bookingData: any = {
        roomId: createRoomBookingDto.roomId,
        userId: createRoomBookingDto.userId,
        userName: createRoomBookingDto.userName,
        userEmail: createRoomBookingDto.userEmail,
        userPhone: createRoomBookingDto.userPhone,
        checkInDate: checkIn,
        checkOutDate: checkOut,
        guestCount,
        numberOfNights: createRoomBookingDto.numberOfNights,
        roomPrice: effectiveRoomPrice,
        roomSubtotal,
        mealPlanId,
        mealPlanName,
        mealPlanType,
        mealPricingType,
        mealPrice,
        mealGuestCount: createRoomBookingDto.mealPlanId
          ? (mealGuestCount > 0 ? mealGuestCount : guestCount)
          : 0,
        mealSubtotal,
        mealItems,
        subtotal,
        discount,
        total,
        paid,
        balance,
        status: createRoomBookingDto.status || 'pending',
        notes: createRoomBookingDto.notes,
      };

      if (createdBy) {
        bookingData.createdBy = createdBy;
      }

      if(!['pending','confirmed','checked-in'].includes(bookingData.status)||balance<0)throw new BadRequestException('Invalid booking status or payment');
      return this.db.$transaction(async tx=>{
        const lock=await tx.room.updateMany({where:{id:room.id,status:'available'},data:{status:'booked'}});
        if(!lock.count)throw new ConflictException('Room already booked');
        if(await tx.roomBooking.count({where:{roomId:room.id,status:{notIn:closed}}}))throw new ConflictException('This room already has a booking');
        const b=await tx.roomBooking.create({data:bookingData,include:{room:true}});
        if(b.status==='checked-in')await activate(tx,b);
        return b;
      });
    } catch (error) {
      console.error('Error creating room booking:', error);
      throw error;
    }
  }

  async findAll(query?: Record<string, any>): Promise<RoomBooking[]> {
    try {
      return await this.roomBookingRepository.findAll(query || {});
    } catch (error) {
      console.error('Error finding all room bookings:', error);
      throw error;
    }
  }

  async findOne(id: string): Promise<RoomBooking> {
    try {
      const booking = await this.roomBookingRepository.findOne(id);
      if (!booking) {
        throw new NotFoundException(`Room booking with ID ${id} not found`);
      }
      return booking;
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw error;
      }
      console.error(`Error finding room booking with id ${id}:`, error);
      throw error;
    }
  }

  async findByRoomId(roomId: string): Promise<RoomBooking[]> {
    try {
      return await this.roomBookingRepository.findByRoomId(roomId);
    } catch (error) {
      console.error(`Error finding bookings for room ${roomId}:`, error);
      throw error;
    }
  }

  async findByUserId(userId: string): Promise<RoomBooking[]> {
    try {
      return await this.roomBookingRepository.findByUserId(userId);
    } catch (error) {
      console.error(`Error finding bookings for user ${userId}:`, error);
      throw error;
    }
  }

  async update(id: string, updateRoomBookingDto: UpdateRoomBookingDto): Promise<RoomBooking> {
    try {
      const existingBooking = await this.findOne(id);

      // Recalculate if relevant fields are updated
      const roomPrice = updateRoomBookingDto.roomPrice ?? existingBooking.roomPrice;
      const numberOfNights = updateRoomBookingDto.numberOfNights ?? existingBooking.numberOfNights;
      const discount = updateRoomBookingDto.discount ?? existingBooking.discount;
      const paid = updateRoomBookingDto.paid ?? existingBooking.paid;
      const guestCount = updateRoomBookingDto.guestCount ?? existingBooking.guestCount;

      const roomSubtotal = roomPrice * numberOfNights;

      // Handle meal plan update
      let mealSubtotal = existingBooking.mealSubtotal;
      let mealGuestCount = updateRoomBookingDto.mealGuestCount ?? existingBooking.mealGuestCount;
      const mealSnapshotUpdate: any = {};

      if (updateRoomBookingDto.mealPlanId !== undefined) {
        if (updateRoomBookingDto.mealPlanId === null || updateRoomBookingDto.mealPlanId === '') {
          // Removing meal plan
          mealSnapshotUpdate.mealPlanId = null;
          mealSnapshotUpdate.mealPlanName = null;
          mealSnapshotUpdate.mealPlanType = null;
          mealSnapshotUpdate.mealPricingType = null;
          mealSnapshotUpdate.mealPrice = 0;
          mealSnapshotUpdate.mealGuestCount = 0;
          mealSnapshotUpdate.mealSubtotal = 0;
          mealSnapshotUpdate.mealItems = null;
          mealSubtotal = 0;
          mealGuestCount = 0;
        } else {
          // Changing meal plan — re-snapshot
          const mealPlan = await this.mealPlanService.findOne(updateRoomBookingDto.mealPlanId);

          if (!mealPlan.isActive) {
            throw new BadRequestException('Selected meal plan is not active');
          }

          const effectiveMealGuestCount = mealGuestCount > 0 ? mealGuestCount : guestCount;
          mealSubtotal = this.calculateMealSubtotal(
            mealPlan.price,
            mealPlan.pricingType,
            effectiveMealGuestCount,
            numberOfNights,
          );

          mealSnapshotUpdate.mealPlanId = mealPlan.id;
          mealSnapshotUpdate.mealPlanName = mealPlan.name;
          mealSnapshotUpdate.mealPlanType = mealPlan.type;
          mealSnapshotUpdate.mealPricingType = mealPlan.pricingType;
          mealSnapshotUpdate.mealPrice = mealPlan.price;
          mealSnapshotUpdate.mealGuestCount = effectiveMealGuestCount;
          mealSnapshotUpdate.mealSubtotal = mealSubtotal;
          mealSnapshotUpdate.mealItems = mealPlan.items
            .filter((item) => item.isActive)
            .map((item) => ({ name: item.name, description: item.description }));
        }
      } else if (
        updateRoomBookingDto.mealGuestCount !== undefined ||
        updateRoomBookingDto.numberOfNights !== undefined
      ) {
        // Recalculate meal subtotal if guest count or nights changed but meal plan stayed the same
        if (existingBooking.mealPlanId && existingBooking.mealPricingType) {
          const effectiveMealGuestCount = mealGuestCount > 0 ? mealGuestCount : guestCount;
          mealSubtotal = this.calculateMealSubtotal(
            existingBooking.mealPrice,
            existingBooking.mealPricingType,
            effectiveMealGuestCount,
            numberOfNights,
          );
          mealSnapshotUpdate.mealGuestCount = effectiveMealGuestCount;
          mealSnapshotUpdate.mealSubtotal = mealSubtotal;
        }
      }

      const subtotal = money(roomSubtotal + mealSubtotal + existingBooking.serviceTotal);
      const total = money(subtotal - discount);
      if(paid<money(existingBooking.onlinePaid+existingBooking.cashPaid))throw new BadRequestException('Recorded service payments cannot be removed');
      const balance = money(total - paid);

      const updateData: any = {
        ...Object.fromEntries(Object.entries(updateRoomBookingDto).filter(([k])=>['userName','userEmail','userPhone','userId','checkInDate','checkOutDate','numberOfNights','roomPrice','guestCount','discount','paid','status','notes'].includes(k))),
        ...mealSnapshotUpdate,
        roomSubtotal,
        subtotal,
        total,
        balance,
        guestCount,
      };

      // Remove client-side input fields that are already processed into snapshot
      delete updateData.mealPlanId;
      if (mealSnapshotUpdate.mealPlanId !== undefined) {
        updateData.mealPlanId = mealSnapshotUpdate.mealPlanId;
      } else if (updateRoomBookingDto.mealPlanId === undefined) {
        // Don't touch mealPlanId if not being updated
        delete updateData.mealPlanId;
      }
      delete updateData.mealGuestCount;
      if (mealSnapshotUpdate.mealGuestCount !== undefined) {
        updateData.mealGuestCount = mealSnapshotUpdate.mealGuestCount;
      }

      // Handle date updates
      if (updateRoomBookingDto.checkInDate) {
        updateData.checkInDate = new Date(updateRoomBookingDto.checkInDate);
      }
      if (updateRoomBookingDto.checkOutDate) {
        updateData.checkOutDate = new Date(updateRoomBookingDto.checkOutDate);
      }

      // Validate dates if both are being updated
      if (updateData.checkInDate && updateData.checkOutDate) {
        if (updateData.checkOutDate <= updateData.checkInDate) {
          throw new BadRequestException('Check-out date must be after check-in date');
        }
      }

      if(balance<0)throw new BadRequestException('Review payments and refund any overpayment before saving');
      const status=updateData.status??existingBooking.status;
      if(closed.includes(existingBooking.status)||!['pending','confirmed','checked-in',...closed].includes(status)||
        (existingBooking.status==='checked-in'&&!['checked-in',...closed].includes(status)))throw new BadRequestException('Invalid booking transition');
      if(closed.includes(status)) return this.closeStay(id,updateData,existingBooking.updatedAt);
      return this.db.$transaction(async tx=>{
        const b=await tx.roomBooking.update({where:{id,updatedAt:existingBooking.updatedAt},data:updateData,include:{room:true}});
        if(status==='checked-in'&&existingBooking.status!==status)await activate(tx,b);
        return b;
      });
    } catch (error) {
      if (error instanceof NotFoundException || error instanceof BadRequestException) {
        throw error;
      }
      if (error.code === 'P2025') {
        throw new NotFoundException(`Room booking with ID ${id} not found`);
      }
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.db.$transaction(async tx => {
        const b = await tx.roomBooking.findUniqueOrThrow({ where: { id } });
        if (
          !['pending', 'confirmed', 'cancelled'].includes(b.status) ||
          b.paid || b.onlinePaid || b.cashPaid || b.serviceTotal ||
          await tx.roomSession.count({ where: { bookingId: id } }) ||
          await tx.order.count({ where: { bookingId: id } }) ||
          await tx.checkout.count({ where: { bookingId: id } })
        ) {
          throw new ConflictException('Only unused bookings without payments or stay history can be deleted.');
        }
        // A cancelled reservation may already have been replaced by a new stay.
        if (b.status !== 'cancelled') {
          await assertClose(tx, b, 'cancelled');
          if (await tx.roomSession.count({ where: { roomId: b.roomId, status: { in: ['active','pending','paused'] } } }) ||
              await tx.roomBooking.count({ where: { roomId: b.roomId, id: { not: id }, status: { notIn: closed } } })) {
            throw new ConflictException('This room has another reservation or session.');
          }
          await tx.room.updateMany({
            where: { id: b.roomId, status: 'booked' },
            data: { status: 'available' },
          });
        }
        await tx.roomBooking.delete({ where: { id } });
      }, stayTransaction);
    } catch (error) {
      if (error.code === 'P2025') {
        throw new NotFoundException(`Room booking with ID ${id} not found`);
      }
      throw error;
    }
  }

  async addPayment(id: string, amount: number): Promise<RoomBooking> {
    const booking = await this.findOne(id);
    if (!Number.isFinite(amount) || amount <= 0 || money(amount) !== amount)
      throw new BadRequestException('Enter a positive amount with up to two decimal places');
    if (closed.includes(booking.status) || booking.balance <= 0)
      throw new ConflictException('This bill is closed or already settled.');
    const paid = money(booking.paid + amount);
    if (paid > booking.total)
      throw new BadRequestException('Payment amount exceeds total booking amount');

    // Never retry a stale payment against a different balance.
    try {
      return await this.db.roomBooking.update({
        where: {
          id,
          updatedAt: booking.updatedAt,
          paid: booking.paid,
          total: booking.total,
          status: booking.status,
        },
        data: { paid, balance: money(booking.total - paid) },
      });
    } catch (error) {
      if (['P2025', 'P2034'].includes(error.code))
        throw new ConflictException('The bill changed. Check the current balance before recording payment.');
      throw error;
    }
  }

  async releaseRoom(bookingId: string): Promise<RoomBooking> {
    return this.closeStay(bookingId, { status: 'checked-out' });
  }

  private closeStay(id:string, data:any, updatedAt?:Date) {
    return retryWrite(()=>this.db.$transaction(async tx=>{
      const current=await tx.roomBooking.findUnique({where:{id}});
      if (!current) throw new NotFoundException('Booking not found');
      const roomId = current.roomId;
      if(closed.includes(current.status)||(updatedAt&&+updatedAt!==+current.updatedAt))throw new ConflictException('Booking changed. Refresh and try again.');
      await assertClose(tx,{...current,...data},data.status);
      await tx.room.update({where:{id:roomId},data:{status:'available'}});
      await tx.roomSession.updateMany({
        where:{roomId,status:{in:['active','pending','paused']}},
        data:{status:'ended',endedAt:new Date()}
      });
      await tx.guestDevice.updateMany({
        where:{roomId,status:{in:['active','pending']}},
        data:{status:'ended'}
      });
      return tx.roomBooking.update({where:{id},data,include:{room:true}});
    }, stayTransaction));
  }

  calculateBalance(booking: RoomBooking): number {
    return booking.total - booking.paid;
  }
}
